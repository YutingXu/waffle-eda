"use strict";
// Roadmap Section 6 — Subgroup A: Schematic Authoring & Editing (6 items + 8 smaller items).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
const {nativeRoundTrip} = require("../support/native-cad.cjs");

globalThis.CFB = require(appFile("shared/encoding-crypto/vendor/cfb.min.js"));
for (const m of [
  "model", "parts", "prefs", "sch-appearance", "sch-objects", "sch-fields",
  "wire-edit", "sch-author", "edit-selection", "hierarchy", "erc", "eco", "bom",
  "nav-common", "pcb-appearance", "pcb-edit", "pcb-list", "spatial", "canvas",
  "sch-place", "paste-special", "sch-import", "auto-wire", "parameter-manager", "sch-templates"
]) require(appFile(m + ".js"));

const A = Waffle;
const S = WaffleSchObjects;
const WE = WaffleWireEdit;
const SA = WaffleSchAppearance;
const PE = WafflePCBEdit;
const PL = WafflePCBList;
const PM = WaffleParameterManager;
const AW = WaffleAutoWire;
const PS = WafflePasteSpecial;
const ST = WaffleSchTemplates;

const R_DEF = WaffleParts.catalogue.find(d => d.prefix === "R");
const C_DEF = WaffleParts.catalogue.find(d => d.prefix === "C");
const U_DEF = WaffleParts.catalogue.find(d => d.symbol?.pins?.length > 2);
assert.ok(R_DEF && C_DEF && U_DEF, "catalogue provides 2-pin R, C and multi-pin U");

function makeProject(name = "Sec6") {
  const project = A.project(name, WaffleParts.catalogue);
  const sch = project.documents.find(d => d.kind === "schematic");
  const defs = new Map(project.library.map(d => [d.id, d]));
  return {project, sch, defs};
}

function close(a, b, tol = 1e-4) {
  assert.ok(Math.abs(a - b) <= tol, `expected ${a} ≈ ${b} (tol ${tol})`);
}

function mockCanvas() {
  const texts = [], strokes = [], rects = [], stack = [];
  const ctx = new Proxy({
    save() { stack.push(Object.fromEntries(Object.entries(this).filter(([, v]) => typeof v !== "function"))); },
    restore() { Object.assign(this, stack.pop() || {}); },
    fillText(text, x, y) { texts.push({text: String(text), x, y}); },
    stroke() { strokes.push(this.strokeStyle); },
    strokeRect(x, y, w, h) { rects.push([x, y, w, h]); },
    measureText(text) { return {width: String(text).length * 1.3}; }
  }, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 1000, height: 700})});
  return {texts, strokes, rects, ctx, view};
}

// ============================================================================
// 1. Dropping a two-pin part onto a wire splits the wire instead of shorting
// ============================================================================
{
  const {project, sch, defs} = makeProject("SplitWire");
  const w = {id: A.id(), kind: "wire", points: [[0, 0], [30.48, 0]]};
  sch.items.push(w);
  const r = A.instantiate(project, R_DEF, [15.24, 0]);
  sch.items.push(r);
  const res = WE.splitForPart(sch, defs, r);
  assert.equal(res.changed, true, "horizontal 2-pin part splits wire");
  const wires = sch.items.filter(i => i.kind === "wire");
  assert.equal(wires.length, 2, "wire split into two segments");
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "pins are on distinct nets (not shorted)");
  assert.ok(conn.byPin.get(r.id + "/1") && conn.byPin.get(r.id + "/2"), "both pins remain connected to their wire halves");

  // Vertical wire + 90-degree rotated capacitor
  const wv = {id: A.id(), kind: "wire", points: [[50.8, 0], [50.8, 30.48]]};
  sch.items.push(wv);
  const c = A.instantiate(project, C_DEF, [50.8, 15.24]);
  c.angle = 90;
  sch.items.push(c);
  assert.equal(WE.splitForPart(sch, defs, c).changed, true, "vertical 90-deg 2-pin part splits wire");
  const conn2 = A.connectivity(sch, defs);
  assert.notEqual(conn2.byPin.get(c.id + "/1"), conn2.byPin.get(c.id + "/2"), "vertical pins not shorted");

  // Two collinear end-to-end wires meeting under the part
  const {project: p2, sch: s2, defs: d2} = makeProject("SplitCollinear");
  s2.items.push(
    {id: A.id(), kind: "wire", points: [[0, 0], [15.24, 0]]},
    {id: A.id(), kind: "wire", points: [[15.24, 0], [30.48, 0]]}
  );
  const r2 = A.instantiate(p2, R_DEF, [15.24, 0]);
  s2.items.push(r2);
  assert.equal(WE.splitForPart(s2, d2, r2).changed, true, "splits two collinear wires meeting between pins");
  const c2 = A.connectivity(s2, d2);
  assert.notEqual(c2.byPin.get(r2.id + "/1"), c2.byPin.get(r2.id + "/2"));

  // Exact pin-span wire is removed rather than leaving zero-length segments
  const {project: p3, sch: s3, defs: d3} = makeProject("SplitExact");
  const r3 = A.instantiate(p3, R_DEF, [15.24, 0]);
  const [pin1, pin2] = A.pins(r3, R_DEF, "schematic");
  s3.items.push({id: A.id(), kind: "wire", points: [pin1.at.slice(), pin2.at.slice()]}, r3);
  assert.equal(WE.splitForPart(s3, d3, r3).changed, true);
  assert.equal(s3.items.filter(i => i.kind === "wire").length, 0, "exact-span wire removed cleanly");

  // Guard: interior T-tap between pins must NOT be severed
  const {project: p4, sch: s4, defs: d4} = makeProject("SplitTapGuard");
  s4.items.push(
    {id: A.id(), kind: "wire", points: [[0, 0], [30.48, 0]]},
    {id: A.id(), kind: "wire", points: [[15.24, 0], [15.24, 10.16]]}
  );
  const r4 = A.instantiate(p4, R_DEF, [15.24, 0]);
  s4.items.push(r4);
  assert.equal(WE.splitForPart(s4, d4, r4).changed, false, "refuses split when interior tap exists between pins");

  // Guard: multi-pin part and graphical part do not split
  const {project: p5, sch: s5, defs: d5} = makeProject("SplitMultiGuard");
  s5.items.push({id: A.id(), kind: "wire", points: [[0, 0], [50.8, 0]]});
  const u = A.instantiate(p5, U_DEF, [25.4, 0]);
  s5.items.push(u);
  assert.equal(WE.splitForPart(s5, d5, u).changed, false, "multi-pin part does not split wire");
  const rg = A.instantiate(p5, R_DEF, [25.4, 0]);
  rg.componentKind = "graphical";
  s5.items.push(rg);
  assert.equal(WE.splitForPart(s5, d5, rg).changed, false, "graphical part does not split wire");

  // Guard: honors schematic.autoSplitWire preference
  WafflePrefs.set("schematic.autoSplitWire", false);
  try {
    const {project: p6, sch: s6, defs: d6} = makeProject("SplitPref");
    s6.items.push({id: A.id(), kind: "wire", points: [[0, 0], [30.48, 0]]});
    const r6 = A.instantiate(p6, R_DEF, [15.24, 0]);
    s6.items.push(r6);
    assert.equal(WE.splitForPart(s6, d6, r6).changed, false, "pref autoSplitWire=false disables split");
  } finally {
    WafflePrefs.set("schematic.autoSplitWire", true);
  }

  // WaffleSchAuthor.placePart also supports splitWire: true
  const {project: p7, sch: s7, defs: d7} = makeProject("AuthorSplit");
  s7.items.push({id: A.id(), kind: "wire", points: [[0, 0], [30.48, 0]]});
  const placed = WaffleSchAuthor.placePart(p7, {sheet: s7.id, def: R_DEF.id, x: 15.24, y: 0, splitWire: true});
  const c7 = A.connectivity(s7, d7);
  assert.notEqual(c7.byPin.get(placed.id + "/1"), c7.byPin.get(placed.id + "/2"));
}

// ============================================================================
// 2. Detach move, 45° / any-angle drag, and automatic junctions outside route
// ============================================================================
{
  // 2a. Move without dragging wires (detach: true vs false)
  const {project, sch, defs} = makeProject("DetachMove");
  const r = A.instantiate(project, R_DEF, [15.24, 0]);
  const [p1, p2] = A.pins(r, R_DEF, "schematic");
  const w1 = {id: A.id(), kind: "wire", points: [[0, 0], p1.at.slice()]};
  const w2 = {id: A.id(), kind: "wire", points: [p2.at.slice(), [30.48, 0]]};
  sch.items.push(r, w1, w2);

  const attached = WaffleEditSelection.translation(sch, defs, [r], {detach: false});
  attached.apply(5.08, 2.54);
  const [p1After] = A.pins(r, R_DEF, "schematic");
  assert.ok(A.same(w1.points.at(-1), p1After.at), "detach:false drags attached wire");

  // Reset and move with detach: true
  const prevEnd = w1.points.at(-1).slice();
  const prevStart2 = w2.points[0].slice();
  const detached = WaffleEditSelection.translation(sch, defs, [r], {detach: true});
  detached.apply(5.08, 2.54);
  assert.ok(A.same(w1.points.at(-1), prevEnd), "detach:true leaves w1 endpoint untouched");
  assert.ok(A.same(w2.points[0], prevStart2), "detach:true leaves w2 endpoint untouched");
  close(r.x, 15.24 + 10.16);
  close(r.y, 5.08);

  // 2b. 45° and arbitrary-angle wire segment drag
  const {sch: sd, defs: dd} = makeProject("AngledDrag");
  const diag = {id: A.id(), kind: "wire", points: [[0, 0], [10.16, 10.16]]};
  sd.items.push(diag);
  const d45 = WE.begin(sd, diag, dd, [5.08, 5.08]);
  assert.ok(d45, "45-deg segment begins drag");
  diag.points = d45.pointsAt([7.62, 2.54], 1.27);
  assert.ok(diag.points.length >= 4);
  const [a0, a1] = [diag.points[1], diag.points[2]];
  close((a1[1] - a0[1]) / (a1[0] - a0[0]), 1, 1e-3);

  // Arbitrary angle (slope 0.5) inside a 3-segment polyline slides along horizontal neighbors
  const {sch: sa, defs: da} = makeProject("AnyAngleDrag");
  const poly = {id: A.id(), kind: "wire", points: [[-10.16, 0], [0, 0], [10.16, 5.08], [25.4, 5.08]]};
  sa.items.push(poly);
  const dAny = WE.begin(sa, poly, da, [5.08, 2.54]);
  assert.ok(dAny, "arbitrary-angle segment begins drag");
  poly.points = dAny.pointsAt([10.16, 2.54], 1.27);
  const pA = poly.points[1], pB = poly.points[2];
  close((pB[1] - pA[1]) / (pB[0] - pA[0]), 0.5, 1e-2);
  close(pA[1], 0, 1e-4);
  close(pB[1], 5.08, 1e-4);

  // Interior T-tap on a 45° segment splits rather than severing connectivity
  const {sch: st, defs: dt} = makeProject("DiagTapDrag");
  const main45 = {id: A.id(), kind: "wire", points: [[0, 0], [10.16, 10.16]]};
  const tap = {id: A.id(), kind: "wire", points: [[5.08, 5.08], [15.24, 5.08]]};
  st.items.push(main45, tap, {id: A.id(), kind: "junction", x: 5.08, y: 5.08});
  const dTap = WE.begin(st, main45, dt, [7.62, 7.62]);
  assert.ok(dTap);
  main45.points = dTap.pointsAt([10.16, 5.08], 1.27);
  const tapConn = A.connectivity(st, dt);
  assert.equal(tapConn.nets.length, 1, "dragging 45-deg wire with interior tap preserves single net");

  // 2c. Automatic junctions outside route commit
  const {sch: sj} = makeProject("AutoJunctions");
  const base = {id: A.id(), kind: "wire", points: [[0, 0], [20.32, 0]]};
  const tJoin = {id: A.id(), kind: "wire", points: [[10.16, 0], [10.16, 10.16]]};
  const cross = {id: A.id(), kind: "wire", points: [[5.08, -5.08], [5.08, 5.08]]};
  const armA = {id: A.id(), kind: "wire", points: [[20.32, 0], [30.48, 0]]};
  const armB = {id: A.id(), kind: "wire", points: [[20.32, 0], [20.32, 10.16]]};
  sj.items.push(base, tJoin, cross, armA, armB);
  const added1 = WE.autoJunctions(sj, [tJoin, cross, armA, armB]);
  const jPts = sj.items.filter(i => i.kind === "junction").map(j => `${j.x.toFixed(2)},${j.y.toFixed(2)}`).sort();
  assert.deepEqual(jPts, ["10.16,0.00", "20.32,0.00"], "T-join and 3-way vertex get junctions; bare 4-way crossing at 5.08,0 does NOT");
  assert.equal(added1.length, 2);
  const added2 = WE.autoJunctions(sj);
  assert.equal(added2.length, 0, "autoJunctions is idempotent");
}

// ============================================================================
// 3. Multi-object inspector with full properties for every schematic kind
//    + Space rotating selected schematic text / netlabel
// ============================================================================
{
  const {project, sch, defs} = makeProject("InspectorAll");
  const samples = [
    ["part", [A.instantiate(project, R_DEF, [0, 0]), A.instantiate(project, R_DEF, [10.16, 0])], ["value", "x", "y", "angle", "mirror", "showRef", "showValue", "componentKind", "locked"]],
    ["wire", [{id: A.id(), kind: "wire", points: [[0, 0], [5, 0]]}, {id: A.id(), kind: "wire", points: [[0, 5], [5, 5]]}], ["width", "signal", "polarity", "tags", "netClass", "diffPair", "locked"]],
    ["bus", [S.make("bus", [0, 0], {points: [[0, 0], [10, 0]], net: "D[0..7]"}), S.make("bus", [0, 5], {points: [[0, 5], [10, 5]], net: "A[0..7]"})], ["net", "width", "locked"]],
    ["busentry", [S.make("busentry", [0, 0]), S.make("busentry", [5, 0], {angle: 90})], ["x", "y", "angle", "size", "locked"]],
    ["netlabel", [{id: A.id(), kind: "netlabel", x: 0, y: 0, text: "A"}, {id: A.id(), kind: "netlabel", x: 5, y: 0, text: "B"}], ["text", "x", "y", "angle", "size", "signal", "polarity", "tags", "netClass", "diffPair", "locked"]],
    ["power", [S.make("power", [0, 0], {text: "GND"}), S.make("power", [5, 0], {text: "VCC", style: "bar"})], ["text", "style", "direction", "showName", "x", "y", "signal", "tags", "locked"]],
    ["port", [S.make("port", [0, 0], {text: "IN", io: "input"}), S.make("port", [5, 0], {text: "OUT", io: "output"})], ["text", "io", "harnessType", "width", "angle", "x", "y", "signal", "tags", "locked"]],
    ["offsheet", [S.make("offsheet", [0, 0], {text: "S1"}), S.make("offsheet", [5, 0], {text: "S2"})], ["text", "io", "harnessType", "angle", "x", "y", "signal", "tags", "locked"]],
    ["junction", [{id: A.id(), kind: "junction", x: 0, y: 0}, {id: A.id(), kind: "junction", x: 5, y: 0}], ["x", "y", "size", "locked"]],
    ["sheetsymbol", [S.make("sheetsymbol", [0, 0], {name: "U_A", file: "a.sch"}), S.make("sheetsymbol", [40, 0], {name: "U_B", file: "b.sch"})], ["name", "file", "x", "y", "w", "h", "locked"]],
    ["label", [{id: A.id(), kind: "label", x: 0, y: 0, text: "Note 1"}, {id: A.id(), kind: "label", x: 5, y: 0, text: "Note 2"}], ["text", "x", "y", "angle", "size", "url", "locked"]],
    ["textframe", [S.make("textframe", [0, 0], {text: "TF1"}), S.make("textframe", [30, 0], {text: "TF2"})], ["text", "x", "y", "w", "h", "size", "note", "border", "fill", "url", "locked"]],
    ["note", [S.make("textframe", [0, 0], {text: "N1", note: true}), S.make("textframe", [30, 0], {text: "N2", note: true})], ["text", "x", "y", "w", "h", "size", "note", "border", "fill", "locked"]],
    ["frame", [S.make("frame", [0, 0], {text: "F1"}), S.make("frame", [50, 0], {text: "F2"})], ["text", "x", "y", "w", "h", "locked"]],
    ["noerc", [S.make("noerc", [0, 0]), S.make("noerc", [5, 0], {symbol: "circle"})], ["x", "y", "symbol", "color", "locked"]],
    ["graphic", [{id: A.id(), kind: "graphic", points: [[0, 0], [5, 0]]}, {id: A.id(), kind: "graphic", points: [[0, 5], [5, 5]]}], ["width", "closed", "fill", "locked"]],
    ["image", [{id: A.id(), kind: "image", x: 0, y: 0, w: 10, h: 10, src: "data:image/png;base64,AA=="}, {id: A.id(), kind: "image", x: 20, y: 0, w: 10, h: 10, src: "data:image/png;base64,AA=="}], ["x", "y", "w", "h", "locked"]],
    ["compilemask", [S.make("compilemask", [0, 0]), S.make("compilemask", [30, 0])], ["enabled", "text", "x", "y", "w", "h", "locked"]],
    ["blanket", [S.make("blanket", [0, 0]), S.make("blanket", [30, 0])], ["text", "x", "y", "w", "h", "signal", "netClass", "diffPair", "tags", "locked"]]
  ];

  for (const [kind, items, expectedKeys] of samples) {
    sch.items.push(...items);
    const ids = items.map(i => i.id);
    const sf = PE.sharedFields(sch, ids);
    assert.equal(sf.kind, kind, `sharedFields kind=${kind}`);
    const keys = sf.fields.map(f => f.key);
    assert.deepEqual(keys, expectedKeys, `sharedFields keys for ${kind}`);
  }

  // Batch edit + mixed detection on ports
  const ports = samples.find(([k]) => k === "port")[1];
  const portIds = ports.map(p => p.id);
  const sfPort = PE.sharedFields(sch, portIds);
  assert.equal(sfPort.fields.find(f => f.key === "io").value, PE.VARIES, "different io shows VARIES");
  PE.applyField(sch, project, portIds, "io", "bidirectional", defs);
  assert.deepEqual(ports.map(p => p.io), ["bidirectional", "bidirectional"]);
  assert.equal(PE.sharedFields(sch, portIds).fields.find(f => f.key === "io").value, "bidirectional");

  // Mixed-kind selection exposes common shared fields and batch edits them
  const lbl = {id: A.id(), kind: "label", x: 0, y: 0, text: "T", angle: 0};
  const nl = {id: A.id(), kind: "netlabel", x: 5, y: 0, text: "N", angle: 0};
  const pt = S.make("port", [10, 0], {text: "P", angle: 0});
  sch.items.push(lbl, nl, pt);
  const mixIds = [lbl.id, nl.id, pt.id];
  const mixed = PE.sharedFields(sch, mixIds);
  assert.equal(mixed.kind, null);
  assert.equal(mixed.kinds.size, 3);
  assert.ok(mixed.fields.some(f => f.key === "angle") && mixed.fields.some(f => f.key === "locked"), "mixed selection exposes common fields");
  PE.applyField(sch, project, mixIds, "angle", 90, defs);
  assert.deepEqual([lbl.angle, nl.angle, pt.angle], [90, 90, 90]);

  // Space rotation for schematic label and netlabel
  assert.equal(S.rotatable(lbl), true, "label is rotatable");
  assert.equal(S.rotatable(nl), true, "netlabel is rotatable");
  S.rotateItem(lbl, 90);
  S.rotateItem(nl, 90);
  assert.equal(lbl.angle, 180);
  assert.equal(nl.angle, 180);
}

// ============================================================================
// 4. Cross-sheet Schematic List with more columns
// ============================================================================
{
  const {project, sch: sch1, defs} = makeProject("CrossSheetList");
  const sch2 = A.sheet("schematic", "Power");
  project.documents.push(sch2);
  const r1 = A.instantiate(project, R_DEF, [10.16, 10.16]); r1.value = "10k"; r1.ref = "R1";
  const r2 = A.instantiate(project, R_DEF, [10.16, 10.16]); r2.value = "10k"; r2.ref = "R2";
  const port1 = S.make("port", [0, 10.16], {text: "VIN", io: "input"});
  const cm = S.make("compilemask", [40, 40], {w: 10, h: 10, text: "Masked"});
  const blk = S.make("blanket", [60, 40], {w: 12, h: 12, text: "USB", netClass: "USB_DIFF"});
  sch1.items.push(r1, port1, cm);
  sch2.items.push(r2, blk);

  const rows = PL.projectRows(project, defs);
  assert.equal(rows.length, 5, "projectRows spans all schematic sheets");
  const rowR1 = rows.find(r => r.id === r1.id);
  const rowR2 = rows.find(r => r.id === r2.id);
  const rowPort = rows.find(r => r.id === port1.id);
  const rowBlk = rows.find(r => r.id === blk.id);
  assert.equal(rowR1.cells.sheet, sch1.name);
  assert.equal(rowR2.cells.sheet, "Power");
  assert.equal(rowR1.cells.libRef, R_DEF.name);
  assert.equal(rowR1.cells.componentKind, "standard");
  assert.equal(rowPort.cells.io, "input");
  assert.equal(rowBlk.cells.netClass, "USB_DIFF");

  const applied = PL.applyAcross(project, defs, [rowR1, rowR2], "value", "4.7k");
  assert.equal(applied.changed, 2);
  assert.equal(applied.touchedScopes.length, 2);
  assert.equal(r1.value, "4.7k");
  assert.equal(r2.value, "4.7k");

  // PCB columns must not include schematic-only columns
  const pcbColKeys = PL.FIELDS.filter(c => !c.sch).map(c => c.key);
  const schColKeys = PL.FIELDS.filter(c => !c.pcb).map(c => c.key);
  assert.ok(!pcbColKeys.includes("sheet") && !pcbColKeys.includes("schNet") && !pcbColKeys.includes("io"));
  assert.ok(schColKeys.includes("sheet") && schColKeys.includes("libRef") && schColKeys.includes("io") && schColKeys.includes("netClass"));
}

// ============================================================================
// 5. Project-wide Parameter Manager with change preview
// ============================================================================
{
  const {project, sch: sch1, defs} = makeProject("ParamManager");
  const sch2 = A.sheet("schematic", "Sub");
  project.documents.push(sch2);
  const r1 = A.instantiate(project, R_DEF, [0, 0]); r1.ref = "R1"; r1.parameters = {MPN: "RC0603-10K", Tolerance: "1%"};
  const r2 = A.instantiate(project, R_DEF, [20, 0]); r2.ref = "R2"; r2.parameters = {MPN: "RC0603-10K", Tolerance: "5%"};
  sch1.items.push(r1);
  sch2.items.push(r2);

  // Parts scope: staged edits, find/replace, column add/rename/fill, selective accept, single apply
  const sess = PM.createSession(project, {defs, scope: "parts"});
  assert.equal(sess.rows.length, 2, "collects parts across all sheets");
  sess.addColumn("Vendor");
  sess.fillColumn("Vendor", "Yageo");
  sess.findReplace("MPN", "RC0603", "AC0603");
  sess.setShow(sess.rows[0].key, "Vendor", true);
  // Before apply, model is untouched
  assert.equal(r1.parameters.MPN, "RC0603-10K", "no mutation before apply");
  assert.equal(r1.parameters.Vendor, undefined);

  const prev = sess.preview();
  assert.ok(prev.changes.length >= 5, "preview lists all staged additions/modifications/visibility");
  // Reject R2's MPN modification
  const r2Mpn = prev.changes.find(c => c.rowKey === sess.rows[1].key && c.param === "MPN");
  assert.ok(r2Mpn);
  sess.setAccepted(r2Mpn.id, false);

  const result = sess.apply();
  assert.ok(result.applied >= 4);
  assert.equal(r1.parameters.MPN, "AC0603-10K", "accepted change applied");
  assert.equal(r2.parameters.MPN, "RC0603-10K", "rejected change skipped");
  assert.equal(r1.parameters.Vendor, "Yageo");
  assert.equal(r2.parameters.Vendor, "Yageo");
  assert.equal(r1.paramShow?.Vendor, true);

  // Rename and remove column
  const sess2 = PM.createSession(project, {defs, scope: "parts"});
  sess2.renameColumn("Vendor", "Manufacturer");
  sess2.removeColumn("Tolerance");
  sess2.apply();
  assert.equal(r1.parameters.Manufacturer, "Yageo");
  assert.equal(r1.parameters.Vendor, undefined);
  assert.equal(r1.parameters.Tolerance, undefined);

  // Regression (#28.6): typing in an empty cell then clearing back to "" prunes phantom add
  const sessClean = PM.createSession(project, {defs, scope: "parts"});
  sessClean.set(sessClean.rows[0].key, "TempNote", "draft");
  assert.equal(sessClean.preview().changes.length, 1);
  sessClean.set(sessClean.rows[0].key, "TempNote", "");
  assert.equal(sessClean.preview().changes.length, 0, "clearing newly edited empty cell leaves no phantom add");

  // Documents scope (including doc.parameters sync) & Project scope
  sch1.parameters = {LegacyRev: "A"};
  const docSess = PM.createSession(project, {defs, scope: "documents"});
  docSess.set(docSess.rows[0].key, "Author", "Ada");
  docSess.set(docSess.rows[0].key, "LegacyRev", "B");
  const docRes = docSess.apply();
  assert.equal(sch1.sheet.params.Author, "Ada");
  assert.equal(sch1.sheet.params.LegacyRev, "B");
  assert.equal(sch1.parameters.LegacyRev, "B", "doc.parameters kept in sync with sheet.params");
  assert.ok(docRes.touchedScopes.some(t => t.doc === sch1 && t.fields.includes("parameters")), "touchedScopes includes parameters field");

  const projSess = PM.createSession(project, {defs, scope: "project"});
  projSess.addColumn("ProjectRev");
  projSess.set(projSess.rows[0].key, "ProjectRev", "2.1");
  projSess.apply();
  assert.equal(project.parameters.ProjectRev, "2.1");
}

// ============================================================================
// 6a. Point-to-point auto-wire
// ============================================================================
{
  const {project, sch, defs} = makeProject("AutoWire");
  const obstacle = A.instantiate(project, R_DEF, [15.24, 0]);
  sch.items.push(obstacle);
  const route = AW.route(sch, defs, [0, 0], [30.48, 0]);
  assert.ok(Array.isArray(route) && route.length >= 2, "auto-wire finds a path");
  assert.ok(A.same(route[0], [0, 0]) && A.same(route.at(-1), [30.48, 0]), "path starts and ends at targets");
  // Every segment must be orthogonal
  for (let i = 1; i < route.length; i++) {
    const dx = Math.abs(route[i][0] - route[i - 1][0]), dy = Math.abs(route[i][1] - route[i - 1][1]);
    assert.ok(dx < 1e-6 || dy < 1e-6, "auto-wire produces orthogonal segments");
  }
  assert.ok(route.length > 2, "auto-wire detours around obstructing part body");
}

// ============================================================================
// 6b. Smart paste between ports, sheet entries and net labels
// ============================================================================
{
  const {project, sch, defs} = makeProject("SmartPaste");
  const clipPorts = {
    kind: "schematic",
    origin: [0, 0],
    items: [
      S.make("port", [0, 0], {text: "SDA", io: "bidirectional"}),
      S.make("port", [0, 5.08], {text: "SCL", io: "input"})
    ]
  };
  const nlPlan = PS.smartBuild(project, sch, clipPorts, defs, {targetKind: "netlabel"});
  assert.equal(nlPlan.items.filter(i => i.kind === "netlabel").length, 2);
  assert.deepEqual(nlPlan.items.filter(i => i.kind === "netlabel").map(i => i.text), ["SDA", "SCL"]);

  const symPlan = PS.smartBuild(project, sch, clipPorts, defs, {targetKind: "sheetsymbol", symbolName: "I2C"});
  const sym = symPlan.items.find(i => i.kind === "sheetsymbol");
  assert.ok(sym && sym.entries.length === 2, "ports -> sheet symbol with 2 entries");
  assert.deepEqual(sym.entries.map(e => e.name), ["SDA", "SCL"]);

  // Paste additional port as a sheet entry onto an existing sheet symbol
  const extraClip = {kind: "schematic", origin: [0, 0], items: [S.make("port", [0, 0], {text: "INT", io: "output"})]};
  const entryPlan = PS.smartBuild(project, sch, extraClip, defs, {targetKind: "sheetentries", symbol: sym});
  entryPlan.apply();
  assert.deepEqual(sym.entries.map(e => e.name), ["SDA", "SCL", "INT"]);

  // Sheet symbol entries -> ports on child sheet with wire stubs
  const clipSym = {kind: "schematic", origin: [0, 0], items: [sym]};
  const backToPorts = PS.smartBuild(project, sch, clipSym, defs, {targetKind: "port", withWires: true});
  assert.deepEqual(backToPorts.items.filter(i => i.kind === "port").map(p => p.text), ["SDA", "SCL", "INT"]);
  assert.equal(backToPorts.items.filter(i => i.kind === "wire").length, 3);

  // Net labels -> offsheet connectors & power ports
  const clipLabels = {kind: "schematic", origin: [0, 0], items: [{id: A.id(), kind: "netlabel", x: 0, y: 0, text: "VCC_3V3"}]};
  const offPlan = PS.smartBuild(project, sch, clipLabels, defs, {targetKind: "offsheet", io: "output"});
  assert.equal(offPlan.items[0].kind, "offsheet");
  assert.equal(offPlan.items[0].text, "VCC_3V3");
  const pwrPlan = PS.smartBuild(project, sch, clipLabels, defs, {targetKind: "power"});
  assert.equal(pwrPlan.items[0].kind, "power");
  assert.equal(pwrPlan.items[0].text, "VCC_3V3");
}

// ============================================================================
// 6c, 6d, 6e. Compile masks, Blankets, Per-violation No-ERC + Altium & Format-2
// ============================================================================
{
  const {project, sch, defs} = makeProject("Directives");
  const rLive = A.instantiate(project, R_DEF, [10.16, 10.16]); rLive.ref = "R1";
  const rMask = A.instantiate(project, R_DEF, [50.8, 10.16]); rMask.ref = "R2";
  const wMask = {id: A.id(), kind: "wire", points: [[40.64, 10.16], [60.96, 10.16]]};
  const nlMask = {id: A.id(), kind: "netlabel", x: 50.8, y: 10.16, text: "MASKED_NET"};
  const mask = S.make("compilemask", [38, 0], {w: 30, h: 20, text: "DNI"});
  sch.items.push(rLive, rMask, wMask, nlMask, mask);

  const masked = S.maskedIds(sch, defs);
  assert.ok(masked.has(rMask.id) && masked.has(wMask.id) && masked.has(nlMask.id), "enclosed items are masked");
  assert.ok(!masked.has(rLive.id), "outside item is not masked");

  // Masked items excluded from connectivity, hierarchy, ERC, ECO, BOM
  const conn = A.connectivity(sch, defs);
  assert.ok(!conn.nets.some(n => n.name === "MASKED_NET"), "masked net excluded from connectivity");
  const hier = WaffleHierarchy.compile(project, {defs});
  assert.ok(!hier.nets.some(n => n.name === "MASKED_NET"), "masked net excluded from hierarchy");
  const pcb = project.documents.find(d => d.kind === "pcb");
  const bp1 = A.instantiate(project, R_DEF, [10, 10]); bp1.ref = "R1"; bp1.value = "OLD"; bp1.link = rLive.link;
  const bp2 = A.instantiate(project, R_DEF, [20, 10]); bp2.ref = "R2"; bp2.value = "OLD"; bp2.link = rMask.link;
  pcb.items.push(bp1, bp2);
  const ecoRes = WaffleECO.preview(project, "*", pcb.id);
  assert.ok(ecoRes.eco.rows.some(r => r.component === "R1"), "unmasked part R1 present in ECO");
  assert.ok(!ecoRes.eco.rows.some(r => r.component === "R2"), "masked part R2 excluded from ECO");
  const bom = WaffleBOM.collect(project, {source: "schematic"});
  assert.ok(!bom.parts.some(p => p.ref === "R2"), "masked part excluded from BOM");

  // Disabling mask restores items everywhere
  mask.enabled = false;
  assert.equal(S.maskedIds(sch, defs).size, 0, "disabled compile mask masks nothing");
  assert.ok(WaffleBOM.collect(project, {source: "schematic"}).parts.some(p => p.ref === "R2"), "disabling mask restores part to BOM");
  mask.enabled = true;

  // Blankets (rect and polygon) — including crossing wire & polygon geometry invariance (#28.3, #28.4)
  const wU = {id: A.id(), kind: "wire", points: [[10.16, 40.64], [25.4, 40.64]], net: "USB_DP"};
  const wCross = {id: A.id(), kind: "wire", points: [[0, 43], [100, 43]], net: "USB_CROSS"};
  const wOut = {id: A.id(), kind: "wire", points: [[10.16, 70], [25.4, 70]], net: "OTHER"};
  const blkRect = S.make("blanket", [5, 35], {w: 25, h: 12, text: "USB", netClass: "USB_DIFF"});
  const blkPoly = S.make("blanket", [5, 35], {points: [[5, 35], [30, 35], [30, 47], [5, 47]], text: "USB_P"});
  sch.items.push(wU, wCross, wOut, blkRect, blkPoly);
  assert.equal(S.blanketContains(blkRect, [15, 40.64]), true);
  assert.equal(S.blanketContains(blkRect, [15, 70]), false);
  assert.equal(S.blanketContains(blkPoly, [15, 40.64]), true);
  assert.equal(S.blanketPerimeter(blkRect, [5, 40], 0.5), true);
  assert.deepEqual([...S.blanketNets(sch, defs, blkRect).nets].sort(), ["USB_CROSS", "USB_DP"], "rect blanket captures enclosed and crossing wires");
  assert.deepEqual([...S.blanketNets(sch, defs, blkPoly).nets].sort(), ["USB_CROSS", "USB_DP"], "polygon blanket captures enclosed and crossing wires");
  assert.equal(S.grips(blkRect).length, 8, "rect blanket has resize grips");
  assert.equal(S.grips(blkPoly).length, 0, "polygon blanket has no rect resize grips");
  // Editing x/y via inspector or list translates polygon blanket points together with x/y
  PE.applyField(sch, project, [blkPoly.id], "x", 15, defs);
  close(blkPoly.x, 15); close(blkPoly.points[0][0], 15); close(blkPoly.points[1][0], 40);
  PL.apply(sch, defs, [blkPoly.id], "y", "45");
  close(blkPoly.y, 45); close(blkPoly.points[0][1], 45); close(blkPoly.points[2][1], 57);
  // Mirroring polygon blanket mirrors points and keeps x/y/w/h synchronized
  WaffleSchPlace.mirrorItems(sch, defs, [blkPoly.id], "x");
  const mb = A.bounds(blkPoly.points);
  close(blkPoly.x, mb[0]); close(blkPoly.y, mb[1]); close(blkPoly.w, mb[2] - mb[0]); close(blkPoly.h, mb[3] - mb[1]);
  // Move back to original position before round-trip
  A.moveItem(blkPoly, 5 - blkPoly.x, 35 - blkPoly.y);

  // Per-violation No-ERC: specific vs generic
  const {project: pe, sch: se, defs: de} = makeProject("NoErcSpecific");
  const inpDef = {
    id: "test-inp", name: "Gate", prefix: "U",
    symbol: {
      shapes: [{kind: "poly", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "IN1", x: -7.62, y: 0, electrical: "input"},
        {number: "2", name: "IN2", x: -7.62, y: 2.54, electrical: "input"}
      ]
    },
    footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}, {number: "2", x: 2, y: 0, w: 1, h: 1}]}
  };
  pe.library.push(inpDef);
  de.set(inpDef.id, inpDef);
  const g1 = A.instantiate(pe, inpDef, [20.32, 20.32]); g1.ref = "U1";
  const [gp1, gp2] = A.pins(g1, inpDef, "schematic");
  se.items.push(g1);
  // Without No-ERC, both input pins report floatingInputs
  const baseErc = WaffleERC.run(pe);
  assert.equal(baseErc.messages.filter(f => f.check === "floatingInputs").length, 2, "both floating input pins reported");

  // Specific No-ERC with wrong check ("unconnectedPins") does NOT suppress floatingInputs on pin 1
  const wrongMarker = S.make("noerc", gp1.at, {checks: ["unconnectedPins"], symbol: "checkbox", color: "#2266aa"});
  // Generic No-ERC on pin 2 suppresses ALL checks
  const genMarker = S.make("noerc", gp2.at);
  se.items.push(wrongMarker, genMarker);
  const midErc = WaffleERC.run(pe);
  assert.equal(midErc.messages.filter(f => f.check === "floatingInputs" && f.point && A.same(f.point, gp1.at)).length, 1, "unlisted check is still reported");
  assert.equal(midErc.messages.filter(f => f.point && A.same(f.point, gp2.at)).length, 0, "generic No-ERC suppresses all checks at pin 2");

  // Updating specific No-ERC to include "floatingInputs" suppresses it at pin 1
  wrongMarker.checks = ["floatingInputs"];
  const afterErc = WaffleERC.run(pe);
  assert.equal(afterErc.messages.filter(f => f.check === "floatingInputs" && f.point && A.same(f.point, gp1.at)).length, 0, "specific No-ERC suppresses listed check");

  // Altium import of Record 22 (specific No-ERC), 211 (compilemask), 225 (blanket)
  const altSrc = [
    "|RECORD=31|FontIdCount=1|Size1=10|FontName1=Arial",
    "|RECORD=22|Location.X=100|Location.Y=100|Symbol=3|SuppressAll=F|SpecificViolation=floatingInputs,unconnectedPins",
    "|RECORD=211|Location.X=10|Location.Y=20|Corner.X=60|Corner.Y=50|Collapsed=F",
    "|RECORD=225|Location.X=100|Location.Y=20|Corner.X=150|Corner.Y=60"
  ].join("\n");
  const altRead = WaffleSCH.read("Directives.SchDoc", null, altSrc).documents[0];
  const impNoErc = altRead.items.find(i => i.kind === "noerc");
  const impMask = altRead.items.find(i => i.kind === "compilemask");
  const impBlanket = altRead.items.find(i => i.kind === "blanket");
  assert.ok(impNoErc && impNoErc.symbol === "circle" && impNoErc.checks?.includes("floatingInputs"));
  assert.ok(impMask && impMask.w > 0 && impMask.h > 0);
  assert.ok(impBlanket && impBlanket.w > 0 && impBlanket.h > 0);

  // Format-2 native round-trip of compilemask, blanket, specific noerc
  sch.items.push(S.make("noerc", [10.16, 20.32], {checks: ["floatingInputs"], symbol: "checkbox", color: "#2266aa"}));
  const rt = A.validate(nativeRoundTrip(project));
  const rtSch = rt.documents.find(d => d.kind === "schematic");
  assert.ok(rtSch.items.some(i => i.kind === "compilemask" && i.text === "DNI"));
  assert.ok(rtSch.items.some(i => i.kind === "blanket" && i.netClass === "USB_DIFF"));
  assert.ok(rtSch.items.some(i => i.kind === "noerc" && Array.isArray(i.checks) && i.checks[0] === "floatingInputs" && i.symbol === "checkbox"));
}

// ============================================================================
// 6f. Separate visible, snap and electrical grids
// ============================================================================
{
  const {project, sch, defs} = makeProject("Grids");
  sch.grid = 1.27;
  sch.visibleGrid = 5.08;
  sch.visibleGridStyle = "dots";
  sch.electricalGrid = 2.0;
  sch.electricalGridOn = true;
  sch.snapGridOn = true;

  // Format-2 round-trip preserves all separate grid fields
  const rt = A.validate(nativeRoundTrip(project));
  const rtSch = rt.documents.find(d => d.kind === "schematic");
  assert.equal(rtSch.grid, 1.27);
  assert.equal(rtSch.visibleGrid, 5.08);
  assert.equal(rtSch.visibleGridStyle, "dots");
  assert.equal(rtSch.electricalGrid, 2.0);
  assert.equal(rtSch.electricalGridOn, true);

  // Canvas snapPoint respects electricalGridOn, electricalGrid radius, and snapGridOn
  const r = A.instantiate(project, R_DEF, [10.16, 10.16]);
  sch.items.push(r);
  const [pin1] = A.pins(r, R_DEF, "schematic");
  const {view} = mockCanvas();
  view.fit(sch, defs);

  const probe = [pin1.at[0] + 1.5, pin1.at[1] + 0.1];
  const sOn = view.snapPoint(sch, defs, probe);
  assert.ok(A.same(sOn, pin1.at), "electrical grid snaps within 2.0mm range");

  sch.electricalGrid = 0.5;
  const sNarrow = view.snapPoint(sch, defs, probe);
  assert.ok(!A.same(sNarrow, pin1.at), "narrower electrical grid does not pull from 1.5mm away");

  sch.electricalGrid = 2.0;
  sch.electricalGridOn = false;
  const sOff = view.snapPoint(sch, defs, probe);
  assert.ok(!A.same(sOff, pin1.at), "electricalGridOn=false disables hotspot capture");
  close(sOff[0], A.snap(probe[0], sch.grid));

  sch.snapGridOn = false;
  const sFree = view.snapPoint(sch, defs, probe);
  close(sFree[0], probe[0]);
  close(sFree[1], probe[1]);
}

// ============================================================================
// 6g. Sheet templates and title blocks (ISO + custom + project apply)
// ============================================================================
{
  const {project, sch: sch1, defs} = makeProject("Templates");
  const sch2 = A.sheet("schematic", "Sheet 2");
  sch2.sheet = {
    size: "A4", orientation: "landscape", titleBlock: "standard",
    params: {Title: "Power Stage", DocumentNumber: "SCH-02"}
  };
  project.documents.push(sch2);

  // Configure custom title block on sch1 and capture template
  sch1.sheet = {
    size: "A3", orientation: "landscape", titleBlock: "custom", border: true, showZones: false,
    params: {Title: "Top Sheet", DocumentNumber: "SCH-01", Company: "Acme Corp", Revision: "B"},
    customTitleBlock: {
      w: 100, h: 30,
      fields: [
        {label: "Title", value: "=Title", x: 0, y: 0, w: 70, h: 15, bold: true},
        {label: "Company", value: "=Company", x: 0, y: 15, w: 70, h: 15},
        {label: "Rev", value: "=Revision", x: 70, y: 0, w: 30, h: 30}
      ]
    }
  };
  const tpl = ST.capture(sch1, {name: "Acme A3"});
  assert.equal(tpl.sheet.size, "A3");
  assert.equal(tpl.sheet.titleBlock, "custom");

  // Apply to project preserving per-sheet identity (Title & DocumentNumber)
  const touched = ST.applyToProject(project, tpl, {preserveIdentity: true});
  assert.equal(touched.length, 2);
  assert.equal(sch2.sheet.size, "A3");
  assert.equal(sch2.sheet.titleBlock, "custom");
  assert.equal(sch2.sheet.showZones, false);
  assert.equal(sch2.sheet.params.Company, "Acme Corp");
  assert.equal(sch2.sheet.params.Title, "Power Stage", "preserveIdentity keeps per-sheet Title");
  assert.equal(sch2.sheet.params.DocumentNumber, "SCH-02", "preserveIdentity keeps per-sheet DocumentNumber");

  // Verify custom and ISO title blocks render resolved text on canvas
  const g1 = mockCanvas();
  SA.page(g1.ctx, sch2, 4, null, null, project);
  assert.ok(g1.texts.some(t => t.text === "Power Stage"), "custom title block renders resolved =Title");
  assert.ok(g1.texts.some(t => t.text === "Acme Corp"), "custom title block renders resolved =Company");

  sch2.sheet.titleBlock = "iso";
  const g2 = mockCanvas();
  SA.page(g2.ctx, sch2, 4, null, null, project);
  assert.ok(g2.texts.some(t => t.text === "Power Stage"), "ISO 7200 title block renders resolved Title");
  assert.ok(g2.texts.some(t => t.text === "SCH-02"), "ISO 7200 title block renders DocumentNumber");
}

// ============================================================================
// 6h. Special strings on canvas (nested, cycle-safe, toggle, netlabel guard)
// ============================================================================
{
  const {project, sch, defs} = makeProject("SpecialStrings");
  project.parameters = {Company: "Waffle Labs", Nested: "=Company", LoopA: "=LoopB", LoopB: "=LoopA"};
  sch.sheet = {
    size: "A4", orientation: "landscape", titleBlock: "standard",
    params: {Title: "Main Controller", Revision: "3.0"}
  };

  assert.equal(SA.resolveSpecialStrings("=Title", project, sch), "Main Controller");
  assert.equal(SA.resolveSpecialStrings("=Nested", project, sch), "=Company", "single-pass resolution never double-expands parameter values");
  assert.equal(SA.resolveSpecialStrings("=SheetNumber", project, sch), "1");
  assert.equal(SA.resolveSpecialStrings("=SheetTotal", project, sch), "1");
  assert.equal(SA.resolveSpecialStrings("=LoopA", project, sch), "=LoopB", "self-referential parameters stay safe");

  // Canvas rendering resolves label, textframe, and part value, but NEVER netlabel
  const lbl = {id: A.id(), kind: "label", x: 10.16, y: 10.16, text: "=Title"};
  const tf = S.make("textframe", [20.32, 10.16], {w: 40, h: 12, text: "Rev =Revision"});
  const nl = {id: A.id(), kind: "netlabel", x: 10.16, y: 20.32, text: "=Title"};
  const libDef = {...R_DEF, id: "std-r-libparam", parameters: {LibSpec: "0603-1%"}};
  project.library.push(libDef);
  defs.set(libDef.id, libDef);
  const r = A.instantiate(project, libDef, [30.48, 30.48]); r.value = "=LibSpec"; r.parameters = {Tag: "=Company"}; r.paramShow = {Tag: true};
  sch.items.push(lbl, tf, nl, r);

  SA.setProject(project);
  SA.convertSpecialStrings(true);
  const gOn = mockCanvas();
  gOn.view.fit(sch, defs);
  gOn.view.render(sch, defs, {project});
  const valsOn = gOn.texts.map(t => t.text);
  assert.ok(valsOn.includes("Main Controller"), "canvas resolves =Title on label");
  assert.ok(valsOn.includes("0603-1%"), "canvas resolves library-inherited =LibSpec on part comment via def");
  assert.ok(valsOn.includes("Waffle Labs"), "canvas resolves =Company on shown part parameter");
  assert.ok(valsOn.some(t => t.includes("Rev 3.0")), "canvas resolves inline =Revision in textframe");
  assert.ok(valsOn.includes("=Title"), "netlabel stays literal =Title and is never expanded");

  // Regression (#28.2): toggling schematic.convertSpecialStrings pref updates cached SA state immediately
  WafflePrefs.set("schematic.convertSpecialStrings", false);
  try {
    assert.equal(SA.convertSpecialStrings(), false, "prefs.set updates SA.convertSpecialStrings cache live");
    assert.equal(SA.displayText("=Title", sch, project), "=Title");
  } finally {
    WafflePrefs.set("schematic.convertSpecialStrings", true);
    assert.equal(SA.convertSpecialStrings(), true);
  }

  // Regression (PR #334 M7 + Perf #6 + Perf #14): aliases (=Company, =SheetCount, =Variant), non-special `=`, dot grid
  project.variants = [{id: "v1", name: "LowPower", parts: {}}];
  project.activeVariant = "v1";
  assert.equal(SA.resolveSpecialStrings("=SheetCount", project, sch), "1", "=SheetCount alias resolves");
  assert.equal(SA.resolveSpecialStrings("=Variant", project, sch), "LowPower", "=Variant alias resolves");
  assert.equal(SA.resolveSpecialStrings("=CompanyName", project, sch), "Waffle Labs", "=CompanyName falls back to Company param");
  assert.equal(SA.resolveSpecialStrings("V=IR and Gain = 10", project, sch), "V=IR and Gain = 10", "non-special '=' stays untouched");
  const gDots = mockCanvas();
  SA.page(gDots.ctx, {...sch, visibleGridStyle: "dots"}, 4, null, true, project);
  assert.ok(gDots.rects.length > 0, "dot grid renders cleanly on mock canvas");
}

// ============================================================================
// 7. PR #334 Review Regressions (Auto-Wire, Wire-Edit, Parameter Manager,
//    Sheet Sync, PCB Annotate, Channel Tabs, Harness Resize, SCH List)
// ============================================================================
{
  for (const m of ["sch-harness", "multichannel", "sheet-connections", "channel-tabs", "sheet-sync", "annotate", "pcb-annotate"]) {
    require(appFile(m + ".js"));
  }

  // 7a. Auto-Wire: off-grid endpoints produce orthogonal jogs (different cells & same cell) + cached obstacles
  {
    const {sch, defs} = makeProject("AutoWireOrtho");
    const assertOrtho = (pts, label) => {
      assert.ok(pts.length >= 2, label + ": route has >= 2 points");
      for (let k = 1; k < pts.length; k++) {
        const dx = Math.abs(pts[k][0] - pts[k - 1][0]), dy = Math.abs(pts[k][1] - pts[k - 1][1]);
        assert.ok(dx < 1e-4 || dy < 1e-4, `${label}: segment ${k} is orthogonal (dx=${dx}, dy=${dy})`);
      }
    };
    const fromOff = [1.5, 0.3], toOff = [10.4, 5.2];
    const pts1 = AW.route(sch, defs, fromOff, toOff, {grid: 1.27});
    assertOrtho(pts1, "off-grid different cells");
    close(pts1[0][0], fromOff[0]); close(pts1[0][1], fromOff[1]);
    close(pts1.at(-1)[0], toOff[0]); close(pts1.at(-1)[1], toOff[1]);

    const obs = AW.prepareObstacles(sch, defs, 1.27);
    const ptsCached = AW.route(sch, defs, fromOff, toOff, {grid: 1.27, obstacles: obs});
    assert.deepEqual(ptsCached, pts1, "prepareObstacles route matches uncached route");

    const sameCellPts = AW.route(sch, defs, [0.1, 0.2], [0.4, 0.5], {grid: 1.27});
    assertOrtho(sameCellPts, "off-grid same cell");
    close(sameCellPts[0][0], 0.1); close(sameCellPts[0][1], 0.2);
    close(sameCellPts.at(-1)[0], 0.4); close(sameCellPts.at(-1)[1], 0.5);
  }

  // 7b. Parameter Manager: inherited revert prunes staged change & removing override restores inherited value
  {
    const {project, sch, defs} = makeProject("ParamMgrRevert");
    const libDef = {...R_DEF, id: "pm-r-def", parameters: {MPN: "RC0603FR-0710KL", Tol: "1%"}};
    project.library.push(libDef);
    defs.set(libDef.id, libDef);
    const r1 = A.instantiate(project, libDef, [10.16, 10.16]); r1.ref = "R1"; r1.parameters = {Tol: "0.1%"};
    const r2 = A.instantiate(project, libDef, [20.32, 10.16]); r2.ref = "R2";
    sch.items.push(r1, r2);

    const sess = PM.createSession(project, {scope: "parts", defs});
    const k1 = sch.id + ":" + r1.id, k2 = sch.id + ":" + r2.id;
    // Edit inherited MPN on r1, then revert to exact library value -> must prune cleanly
    sess.set(k1, "MPN", "ALT-MPN");
    assert.equal(sess.preview().summary.total, 1, "editing inherited cell stages modify");
    sess.set(k1, "MPN", "RC0603FR-0710KL");
    assert.equal(sess.preview().summary.total, 0, "reverting inherited cell back to libValue prunes staged change");

    // Removing own override on Tol reverts currentCell to inherited libValue
    sess.remove(k1, "Tol");
    const reverted = sess.currentCell(k1, "Tol");
    assert.equal(reverted.value, "1%", "removing own override reverts to inherited library value");
    assert.equal(reverted.inherited, true, "reverted cell is marked inherited");

    // Set-backed pickRows fillColumn only affects targeted rowKeys
    assert.equal(sess.fillColumn("Vendor", "Yageo", [k2]), 1);
    assert.equal(sess.currentCell(k2, "Vendor").value, "Yageo");
    assert.equal(sess.currentCell(k1, "Vendor").value, "");
  }

  // 7c. Sheet Sync: port-from-entry preserves Altium-painted netlabel ports without corrupting kind/schPaint
  {
    const {project, sch: parent, defs} = makeProject("SheetSyncAltium");
    const child = A.sheet("schematic", "Sub");
    project.documents.push(child);
    const sym = S.make("sheetsymbol", [20, 20], {name: "U_SUB", sheet: child.id});
    sym.entries = [{id: A.id(), name: "SIG_A", side: "left", offset: 5.08, io: "input", harnessType: "SPI"}];
    parent.items.push(sym);
    const altPort = {
      id: A.id(), kind: "netlabel", x: 10.16, y: 10.16, text: "SIG_A",
      schPaint: {type: "port", style: 0, width: 10, height: 2.54, offset: [-10, 0], align: "center"}
    };
    child.items.push(altPort);

    const d1 = WaffleSheetSync.diff(project);
    assert.equal(d1.rows.length, 1);
    d1.rows[0].action = "port-from-entry";
    const counts = WaffleSheetSync.apply(project, d1.rows, {defs});
    assert.equal(counts.updatedPorts, 1);
    assert.equal(altPort.kind, "netlabel", "Altium-painted port keeps kind: netlabel");
    assert.equal(altPort.schPaint.type, "port", "Altium schPaint metadata preserved");
    assert.deepEqual(altPort.schPaint.offset, [-10, 0], "Altium schPaint offset preserved");
    assert.equal(altPort.io, "input", "Altium port io updated");
    assert.equal(altPort.harnessType, "SPI", "Altium port harnessType updated");
    assert.equal(WaffleSheetSync.diff(project).rows.length, 0, "re-diff reports in sync after port-from-entry");
  }

  // 7d. PCB Annotate: board.sync.base only updates when back-annotation succeeds, and touched includes sync/review/todo
  {
    const {project, sch} = makeProject("PCBAnnotateSync");
    const board = project.documents.find(d => d.kind === "pcb");
    const sr1 = A.instantiate(project, R_DEF, [10.16, 10.16]); sr1.ref = "R10"; sr1.link = "lnk-1";
    const sr2 = A.instantiate(project, R_DEF, [20.32, 10.16]); sr2.ref = "R20"; sr2.link = "lnk-2"; sr2.designatorLocked = true;
    sch.items.push(sr1, sr2);
    const br1 = A.instantiate(project, R_DEF, [10, 10], "pcb"); br1.ref = "R10"; br1.link = "lnk-1";
    const br2 = A.instantiate(project, R_DEF, [20, 10], "pcb"); br2.ref = "R20"; br2.link = "lnk-2";
    const br3 = A.instantiate(project, R_DEF, [30, 10], "pcb"); br3.ref = "R30"; // unlinked
    board.items.push(br1, br2, br3);
    board.sync = {base: {[br1.id]: ["R10", "10k"], [br2.id]: ["R20", "10k"], [br3.id]: ["R30", "10k"]}};
    const todo = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 20, h: 10, widget: {type: "todo", state: {rows: [{text: "Check @R10 value"}]}}};
    sch.items.push(todo);
    project.review = {records: {rec1: {id: "rec1", type: "thread", doc: board.id, text: "Inspect @R10 pad"}}};

    const plan = WafflePCBAnnotate.planPCB(project, board.id, {order: "across-down", action: "annotate"});
    const touched = [];
    WafflePCBAnnotate.preparePCB(project, plan, {backAnnotate: true}).execute(touched);
    assert.equal(board.sync.base[br1.id][0], "R1", "synced footprint updates board.sync.base");
    assert.equal(board.sync.base[br2.id][0], "R20", "locked schematic footprint does NOT corrupt board.sync.base");
    assert.equal(board.sync.base[br3.id][0], "R30", "unlinked footprint does NOT corrupt board.sync.base");
    assert.ok(touched.some(t => t.doc === board && t.fields?.includes("sync")), "touched includes board sync field");
    assert.ok(touched.some(t => t.fields?.includes("review")), "touched includes project review field");
    assert.ok(touched.some(t => t.doc === sch && t.items?.includes(todo)), "touched includes rewritten todo item");
    assert.equal(project.review.records.rec1.text, "Inspect @R1 pad");
    assert.equal(todo.widget.state.rows[0].text, "Check @R1 value");
  }

  // 7e. Channel Tabs: canvasOptions caches compiledView by (rev, doc, instanceId) and displayPart uses live prototype view
  {
    const {project, sch: top, defs} = makeProject("ChannelTabsCache");
    const sub = A.sheet("schematic", "Amp");
    project.documents.push(sub);
    const r = A.instantiate(project, R_DEF, [10.16, 10.16]); r.ref = "R1";
    sub.items.push(r);
    top.items.push(S.make("sheetsymbol", [20, 20], {name: "Repeat(CH,1,2)", sheet: sub.id}));
    const insts = WaffleChannelTabs.instancesForDoc(project, sub);
    assert.equal(insts.length, 2);
    let rev = 1;
    const cache = new Map();
    const host = {
      project: () => project, defs: () => defs, revision: () => rev, doc: () => sub,
      projectCache: (k, init) => { if (!cache.has(k)) cache.set(k, init()); return cache.get(k); }
    };
    WaffleChannelTabs.setActiveInstance(host, sub.id, insts[0].id);
    const o1 = WaffleChannelTabs.canvasOptions(host, sub);
    const o2 = WaffleChannelTabs.canvasOptions(host, sub);
    assert.ok(o1.compiledView && o1.compiledView === o2.compiledView, "compiledView cached across frames at same rev");
    const v1 = o1.compiledView.displayPart(r);
    const v2 = o1.compiledView.displayPart(r);
    assert.equal(v1, v2, "displayPart caches projected view per part");
    r.x = 25.4;
    assert.equal(v1.x, 25.4, "cached displayPart view reflects live part coordinates");
    rev = 2;
    const o3 = WaffleChannelTabs.canvasOptions(host, sub);
    assert.notEqual(o3.compiledView, o1.compiledView, "compiledView invalidates when rev advances");
  }

  // 7f. Harness connector resize via pcb-edit & pcb-list reflows attached wires
  {
    const {project, sch, defs} = makeProject("HarnessResizeReflow");
    const hc = S.make("harnessconnector", [10.16, 10.16], {harnessType: "SPI", side: "left", entries: [
      {id: A.id(), name: "SCK", side: "right", offset: 2.54},
      {id: A.id(), name: "MOSI", side: "right", offset: 5.08}
    ]});
    const e0Before = WaffleSchHarness.entryPoint(hc, hc.entries[0]);
    const w0 = {id: A.id(), kind: "wire", points: [e0Before.slice(), [e0Before[0] + 10.16, e0Before[1]]]};
    sch.items.push(hc, w0);
    const touched = new Set();
    PE.applyField(sch, project, [hc.id], "w", hc.w + 5.08, defs, {touched});
    const e0After1 = WaffleSchHarness.entryPoint(hc, hc.entries[0]);
    close(w0.points[0][0], e0After1[0]);
    assert.ok(touched.has(w0), "pcb-edit harnessconnector resize updates and touches attached wire");

    const touched2 = new Set();
    PL.apply(sch, defs, [hc.id], "w", String(hc.w + 5.08), {unit: "mm", touched: touched2});
    const e0After2 = WaffleSchHarness.entryPoint(hc, hc.entries[0]);
    close(w0.points[0][0], e0After2[0]);
    assert.ok(touched2.has(w0), "pcb-list harnessconnector resize updates and touches attached wire");
  }

  // 7g. SCH List skips connectivity when kinds excludes "wire"
  {
    const {project, sch, defs} = makeProject("ListSkipConn");
    sch.items.push(A.instantiate(project, R_DEF, [10.16, 10.16]), {id: A.id(), kind: "wire", points: [[0, 0], [10, 0]]});
    const origConn = A.connectivity;
    let calls = 0;
    A.connectivity = (...args) => { calls++; return origConn(...args); };
    try {
      PL.rows(sch, defs, {kinds: ["part"]});
      assert.equal(calls, 0, "PL.rows skips connectivity when kinds excludes wire");
      PL.rows(sch, defs, {kinds: ["wire"]});
      assert.equal(calls, 1, "PL.rows computes connectivity when kinds includes wire");
    } finally {
      A.connectivity = origConn;
    }
  }
}

console.log("sch-authoring-section6 ok");
