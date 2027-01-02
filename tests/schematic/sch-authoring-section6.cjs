"use strict";
// Roadmap Section 6 — Subgroup A: Schematic Authoring & Editing (6 items + 8 smaller items).
const assert = require("node:assert/strict");
const {load, defsOf, wire, nl, close: closeVal, mockCanvas} = require("./support/helpers.cjs");
const {nativeRoundTrip} = require("../support/native-cad.cjs");

load([
  "model", "kernel/runtime/project-session", "parts", "prefs", "sch-appearance", "sch-objects", "sch-harness", "sch-fields",
  "wire-edit", "sch-author", "edit-selection", "hierarchy", "erc", "eco", "variants", "bom",
  "nav-common", "pcb-appearance", "pcb-edit", "pcb-list", "spatial", "canvas",
  "sch-place", "paste-special", "sch-import", "auto-wire", "parameter-manager", "sch-templates", "undo-store"
], {cfb: true});

const A = Waffle, S = WaffleSchObjects, WE = WaffleWireEdit, SA = WaffleSchAppearance;
const PE = WafflePCBEdit, PL = WafflePCBList, PM = WaffleParameterManager;
const AW = WaffleAutoWire, PS = WafflePasteSpecial, ST = WaffleSchTemplates, V = WaffleVariants;
const R_DEF = WaffleParts.catalogue.find(d => d.prefix === "R"), C_DEF = WaffleParts.catalogue.find(d => d.prefix === "C"), U_DEF = WaffleParts.catalogue.find(d => d.symbol?.pins?.length > 2);
assert.ok(R_DEF && C_DEF && U_DEF);
const close = (a, b, tol = 1e-4) => closeVal(a, b, tol);
const makeProject = (name = "Sec6", lib = [R_DEF, C_DEF, U_DEF]) => {
  const project = A.project(name, lib), sch = project.documents.find(d => d.kind === "schematic");
  return {project, sch, defs: defsOf(project)};
};

// ============================================================================
// 1. Dropping a two-pin part onto a wire splits the wire instead of shorting
// ============================================================================
{
  function splitCase(wires, def, at, angle = 0, extra = {}) {
    const {project, sch, defs} = makeProject("Split");
    const wItems = wires.map(pts => wire(...pts));
    const part = Object.assign(A.instantiate(project, def, at), {angle}, extra);
    sch.items.push(...wItems, part);
    const res = WE.splitForPart(sch, defs, part);
    return {project, sch, defs, part, wItems, res};
  }

  // Horizontal & vertical 90° splits
  for (const [pts, def, at, ang] of [
    [[[[0, 0], [30.48, 0]]], R_DEF, [15.24, 0], 0],
    [[[[50.8, 0], [50.8, 30.48]]], C_DEF, [50.8, 15.24], 90],
    [[[[0, 0], [15.24, 0]], [[15.24, 0], [30.48, 0]]], R_DEF, [15.24, 0], 0]
  ]) {
    const {sch, defs, part, res} = splitCase(pts, def, at, ang);
    assert.equal(res.changed, true);
    const conn = A.connectivity(sch, defs);
    assert.ok(conn.byPin.get(part.id + "/1") && conn.byPin.get(part.id + "/2"));
    assert.notEqual(conn.byPin.get(part.id + "/1"), conn.byPin.get(part.id + "/2"));
  }

  // Exact pin-span wire (single & two meeting strictly between pins) -> removed cleanly & included in touched
  const {project: pEx, sch: sEx, defs: dEx} = makeProject("SplitExact");
  const rEx = A.instantiate(pEx, R_DEF, [15.24, 0]);
  const [p0, p1] = A.pins(rEx, R_DEF, "schematic").map(p => p.at);
  const wShort = wire(p0.slice(), p1.slice());
  sEx.items.push(wShort, rEx);
  const sp1 = WE.splitForPart(sEx, dEx, rEx);
  assert.ok(sp1.changed && sEx.items.filter(i => i.kind === "wire").length === 0 && sp1.touched.includes(wShort));
  const mid = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
  const wA = wire(p0.slice(), mid.slice()), wB = wire(mid.slice(), p1.slice());
  sEx.items.push(wA, wB);
  const sp2 = WE.splitForPart(sEx, dEx, rEx);
  assert.ok(sp2.changed && sp2.removed.length === 2 && sp2.touched.includes(wA) && sp2.touched.includes(wB));

  // Guards: interior T-tap, multi-pin part, graphical part, autoSplitWire=false pref
  assert.equal(splitCase([[[0, 0], [30.48, 0]], [[15.24, 0], [15.24, 10.16]]], R_DEF, [15.24, 0]).res.changed, false);
  assert.equal(splitCase([[[0, 0], [50.8, 0]]], U_DEF, [25.4, 0]).res.changed, false);
  assert.equal(splitCase([[[0, 0], [50.8, 0]]], R_DEF, [25.4, 0], 0, {componentKind: "graphical"}).res.changed, false);
  WafflePrefs.set("schematic.autoSplitWire", false);
  try { assert.equal(splitCase([[[0, 0], [30.48, 0]]], R_DEF, [15.24, 0]).res.changed, false); }
  finally { WafflePrefs.set("schematic.autoSplitWire", true); }

  // WaffleSchAuthor.placePart({splitWire: true})
  const {project: p7, sch: s7, defs: d7} = makeProject("AuthorSplit");
  s7.items.push(wire([0, 0], [30.48, 0]));
  const placed = WaffleSchAuthor.placePart(p7, {sheet: s7.id, def: R_DEF.id, x: 15.24, y: 0, splitWire: true});
  const c7 = A.connectivity(s7, d7);
  assert.notEqual(c7.byPin.get(placed.id + "/1"), c7.byPin.get(placed.id + "/2"));
}

// ============================================================================
// 2. Detach move, arbitrary-angle / tapped-45° wire drag & automatic junctions
// ============================================================================
{
  const {project, sch, defs} = makeProject("DetachMove");
  const r = A.instantiate(project, R_DEF, [15.24, 0]);
  const [p1, p2] = A.pins(r, R_DEF, "schematic");
  const w1 = wire([0, 0], p1.at.slice()), w2 = wire(p2.at.slice(), [30.48, 0]);
  sch.items.push(r, w1, w2);

  WaffleEditSelection.translation(sch, defs, [r], {detach: false}).apply(5.08, 2.54);
  assert.ok(A.same(w1.points.at(-1), A.pins(r, R_DEF, "schematic")[0].at), "detach:false drags wire");

  const prevEnd = w1.points.at(-1).slice(), prevStart2 = w2.points[0].slice();
  WaffleEditSelection.translation(sch, defs, [r], {detach: true}).apply(5.08, 2.54);
  assert.ok(A.same(w1.points.at(-1), prevEnd) && A.same(w2.points[0], prevStart2), "detach:true leaves wires");
  close(r.x, 25.4); close(r.y, 5.08);

  // Arbitrary angle (slope 0.5) inside 3-segment polyline slides along horizontal neighbors
  const {sch: sa, defs: da} = makeProject("AnyAngleDrag");
  const poly = wire([-10.16, 0], [0, 0], [10.16, 5.08], [25.4, 5.08]);
  sa.items.push(poly);
  poly.points = WE.begin(sa, poly, da, [5.08, 2.54]).pointsAt([10.16, 2.54], 1.27);
  close((poly.points[2][1] - poly.points[1][1]) / (poly.points[2][0] - poly.points[1][0]), 0.5, 1e-2);
  close(poly.points[1][1], 0); close(poly.points[2][1], 5.08);

  // Interior T-tap on a 45° segment preserves single net on drag
  const {sch: st, defs: dt} = makeProject("DiagTapDrag");
  const main45 = wire([0, 0], [10.16, 10.16]), tap = wire([5.08, 5.08], [15.24, 5.08]);
  st.items.push(main45, tap, {id: A.id(), kind: "junction", x: 5.08, y: 5.08});
  main45.points = WE.begin(st, main45, dt, [7.62, 7.62]).pointsAt([10.16, 5.08], 1.27);
  assert.equal(A.connectivity(st, dt).nets.length, 1);

  // Automatic junctions outside route commit (T-join & 3-way vertex get junctions; 4-way crossing does not)
  const {sch: sj} = makeProject("AutoJunctions");
  const items = [wire([0, 0], [20.32, 0]), wire([10.16, 0], [10.16, 10.16]), wire([5.08, -5.08], [5.08, 5.08]), wire([20.32, 0], [30.48, 0]), wire([20.32, 0], [20.32, 10.16])];
  sj.items.push(...items);
  assert.equal(WE.autoJunctions(sj, items.slice(1)).length, 2);
  assert.deepEqual(sj.items.filter(i => i.kind === "junction").map(j => `${j.x.toFixed(2)},${j.y.toFixed(2)}`).sort(), ["10.16,0.00", "20.32,0.00"]);
  assert.equal(WE.autoJunctions(sj).length, 0, "autoJunctions is idempotent");
}

// ============================================================================
// 3. Multi-object inspector for every schematic kind + Space rotation
// ============================================================================
{
  const {project, sch, defs} = makeProject("InspectorAll");
  const samples = [
    ["part", [A.instantiate(project, R_DEF, [0, 0]), A.instantiate(project, R_DEF, [10.16, 0])], ["value", "componentKind", "locked"]],
    ["wire", [wire([0, 0], [5, 0]), wire([0, 5], [5, 5])], ["width", "netClass", "diffPair", "locked"]],
    ["bus", [S.make("bus", [0, 0], {points: [[0, 0], [10, 0]], net: "D[0..7]"}), S.make("bus", [0, 5], {points: [[0, 5], [10, 5]], net: "A[0..7]"})], ["net", "width", "locked"]],
    ["busentry", [S.make("busentry", [0, 0]), S.make("busentry", [5, 0], {angle: 90})], ["angle", "size", "locked"]],
    ["netlabel", [nl(0, 0, "A"), nl(5, 0, "B")], ["text", "angle", "netClass", "locked"]],
    ["power", [S.make("power", [0, 0], {text: "GND"}), S.make("power", [5, 0], {text: "VCC", style: "bar"})], ["text", "style", "showName", "locked"]],
    ["port", [S.make("port", [0, 0], {text: "IN", io: "input"}), S.make("port", [5, 0], {text: "OUT", io: "output"})], ["text", "io", "harnessType", "locked"]],
    ["offsheet", [S.make("offsheet", [0, 0], {text: "S1"}), S.make("offsheet", [5, 0], {text: "S2"})], ["text", "io", "harnessType", "locked"]],
    ["junction", [{id: A.id(), kind: "junction", x: 0, y: 0}, {id: A.id(), kind: "junction", x: 5, y: 0}], ["x", "y", "size", "locked"]],
    ["sheetsymbol", [S.make("sheetsymbol", [0, 0], {name: "U_A", file: "a.sch"}), S.make("sheetsymbol", [40, 0], {name: "U_B", file: "b.sch"})], ["name", "file", "w", "h", "locked"]],
    ["label", [{id: A.id(), kind: "label", x: 0, y: 0, text: "N1"}, {id: A.id(), kind: "label", x: 5, y: 0, text: "N2"}], ["text", "angle", "size", "locked"]],
    ["textframe", [S.make("textframe", [0, 0], {text: "TF1"}), S.make("textframe", [30, 0], {text: "TF2"})], ["text", "w", "h", "border", "locked"]],
    ["note", [S.make("textframe", [0, 0], {text: "N1", note: true}), S.make("textframe", [30, 0], {text: "N2", note: true})], ["text", "note", "fill", "locked"]],
    ["frame", [S.make("frame", [0, 0], {text: "F1"}), S.make("frame", [50, 0], {text: "F2"})], ["text", "w", "h", "locked"]],
    ["noerc", [S.make("noerc", [0, 0]), S.make("noerc", [5, 0], {symbol: "circle"})], ["symbol", "color", "locked"]],
    ["graphic", [{id: A.id(), kind: "graphic", points: [[0, 0], [5, 0]]}, {id: A.id(), kind: "graphic", points: [[0, 5], [5, 5]]}], ["width", "closed", "fill", "locked"]],
    ["image", [{id: A.id(), kind: "image", x: 0, y: 0, w: 10, h: 10, src: "data:image/png;base64,AA=="}, {id: A.id(), kind: "image", x: 20, y: 0, w: 10, h: 10, src: "data:image/png;base64,AA=="}], ["x", "y", "w", "h", "locked"]],
    ["compilemask", [S.make("compilemask", [0, 0]), S.make("compilemask", [30, 0])], ["enabled", "text", "w", "h", "locked"]],
    ["blanket", [S.make("blanket", [0, 0]), S.make("blanket", [30, 0])], ["text", "netClass", "diffPair", "locked"]],
    ["directive", [S.make("directive", [0, 0], {directiveKind: "netClass", netClass: "PWR"}), S.make("directive", [5, 0], {directiveKind: "netClass", netClass: "SIG"})], ["netClass", "locked"]],
    ["harnessconnector", [S.make("harnessconnector", [0, 0], {harnessType: "SPI", entries: []}), S.make("harnessconnector", [20, 0], {harnessType: "I2C", entries: []})], ["harnessType", "locked"]],
    ["signalharness", [S.make("signalharness", [0, 0], {points: [[0, 0], [10, 0]]}), S.make("signalharness", [0, 5], {points: [[0, 5], [10, 5]]})], ["locked"]]
  ];

  for (const [kind, items, mustHave] of samples) {
    sch.items.push(...items);
    const sf = PE.sharedFields(sch, items.map(i => i.id));
    const keys = sf.fields.map(f => f.key);
    assert.equal(sf.kind, kind, `sharedFields kind=${kind}`);
    for (const k of mustHave) assert.ok(keys.includes(k), `${kind} exposes ${k} (got ${keys})`);
    assert.ok(!keys.includes("layer"), `${kind} omits PCB-only layer`);
    if (kind !== "bus") assert.ok(!keys.includes("net"), `${kind} omits PCB-only net`);
  }

  // Batch edit + mixed detection on ports & mixed-kind selection + Space rotation
  const ports = samples.find(([k]) => k === "port")[1], portIds = ports.map(p => p.id);
  assert.equal(PE.sharedFields(sch, portIds).fields.find(f => f.key === "io").value, PE.VARIES);
  PE.applyField(sch, project, portIds, "io", "bidirectional", defs);
  assert.deepEqual(ports.map(p => p.io), ["bidirectional", "bidirectional"]);

  // A part whose symbol has a type of its own shows it, and can be set back to Standard.
  const typed = {...A.clone(R_DEF), id: "typed", componentKind: "standardNoBom"}, two = [0, 10.16].map(x => A.instantiate(project, typed, [x, 40])), twoIds = two.map(i => i.id);
  project.library.push(typed); defs.set(typed.id, typed); sch.items.push(...two);
  const type = () => PE.sharedFields(sch, twoIds, two, defs).fields.find(f => f.key === "componentKind").value;
  assert.equal(type(), "standardNoBom");
  for (const value of ["standard", "jumper"]) {
    PE.applyField(sch, project, twoIds, "componentKind", value, defs);
    assert.deepEqual([type(), ...two.map(i => i.componentKind), A.partParameters.notInBOM(two[0], typed)], [value, value, value, false]);
  }
  PE.applyField(sch, project, twoIds, "componentKind", "standardNoBom", defs);
  assert.ok(type() === "standardNoBom" && two.every(i => !Object.hasOwn(i, "componentKind")), "back at the type of its symbol, the part is as it was");
  const [plain] = samples[0][1];
  for (const value of ["jumper", "standard"]) PE.applyField(sch, project, [plain.id], "componentKind", value, defs);
  assert.ok(!Object.hasOwn(plain, "componentKind"), "Standard is not stated where nothing says otherwise");

  const lbl = {id: A.id(), kind: "label", x: 0, y: 0, text: "T", angle: 0};
  const nlbl = nl(5, 0, "N", {angle: 0}), pt = S.make("port", [10, 0], {text: "P", angle: 0});
  sch.items.push(lbl, nlbl, pt);
  const mixed = PE.sharedFields(sch, [lbl.id, nlbl.id, pt.id]);
  assert.ok(mixed.kind === null && mixed.kinds.size === 3 && mixed.fields.some(f => f.key === "angle"));
  PE.applyField(sch, project, [lbl.id, nlbl.id, pt.id], "angle", 90, defs);
  assert.deepEqual([lbl.angle, nlbl.angle, pt.angle], [90, 90, 90]);
  assert.ok(S.rotatable(lbl) && S.rotatable(nlbl));
  WaffleSchPlace.transformItems(sch, defs, [lbl.id], 90); WaffleSchPlace.transformItems(sch, defs, [nlbl.id], 90);
  assert.deepEqual([lbl.angle, nlbl.angle], [180, 180]);
}

// ============================================================================
// 4. Cross-sheet Schematic List (incl. directive, harnessconnector, signalharness)
// ============================================================================
{
  const {project, sch: sch1, defs} = makeProject("CrossSheetList");
  const sch2 = A.sheet("schematic", "Power");
  project.documents.push(sch2);
  const r1 = Object.assign(A.instantiate(project, R_DEF, [10.16, 10.16]), {value: "10k", ref: "R1"});
  const r2 = Object.assign(A.instantiate(project, R_DEF, [10.16, 10.16]), {value: "10k", ref: "R2"});
  const port1 = S.make("port", [0, 10.16], {text: "VIN", io: "input"});
  const blk = S.make("blanket", [60, 40], {w: 12, h: 12, text: "USB", netClass: "USB_DIFF"});
  sch1.items.push(r1, port1, S.make("compilemask", [40, 40], {w: 10, h: 10, text: "Masked"}),
    S.make("directive", [35, 0], {directiveKind: "netClass", netClass: "PWR"}),
    S.make("harnessconnector", [50, 0], {harnessType: "SPI", entries: []}),
    S.make("signalharness", [60, 0], {points: [[60, 0], [70, 0]]}));
  sch2.items.push(r2, blk);

  const rows = PL.projectRows(project, defs);
  assert.equal(rows.length, 8);
  for (const kind of ["compilemask", "blanket", "directive", "harnessconnector", "signalharness"])
    assert.ok(rows.some(r => r.item.kind === kind), "PL.projectRows includes " + kind);
  const rowR1 = rows.find(r => r.id === r1.id), rowR2 = rows.find(r => r.id === r2.id);
  assert.deepEqual([rowR1.cells.sheet, rowR2.cells.sheet, rowR1.cells.libRef, rowR1.cells.componentKind],
    [sch1.name, "Power", R_DEF.name, "standard"]);
  assert.equal(rows.find(r => r.id === port1.id).cells.io, "input");
  assert.equal(rows.find(r => r.id === blk.id).cells.netClass, "USB_DIFF");

  const applied = PL.applyAcross(project, defs, [rowR1, rowR2], "value", "4.7k");
  assert.deepEqual([applied.changed, applied.touchedScopes.length, r1.value, r2.value], [2, 2, "4.7k", "4.7k"]);
}

// ============================================================================
// 5. Project-wide Parameter Manager (parts, inherited revert, documents, project)
// ============================================================================
{
  const {project, sch: sch1, defs} = makeProject("ParamManager");
  const sch2 = A.sheet("schematic", "Sub");
  project.documents.push(sch2);
  const libDef = {...R_DEF, id: "pm-r-def", parameters: {MPN: "RC0603-10K", Tolerance: "1%"}};
  project.library.push(libDef); defs.set(libDef.id, libDef);
  const r1 = Object.assign(A.instantiate(project, libDef, [0, 0]), {ref: "R1", parameters: {MPN: "RC0603-10K", Tolerance: "0.1%"}});
  const r2 = Object.assign(A.instantiate(project, libDef, [20, 0]), {ref: "R2", parameters: {MPN: "RC0603-10K", Tolerance: "5%"}});
  sch1.items.push(r1); sch2.items.push(r2);

  // Staged edits, find/replace, column ops, selective accept, single apply
  const sess = PM.createSession(project, {defs, scope: "parts"});
  assert.equal(sess.rows.length, 2);
  sess.addColumn("Vendor");
  sess.fillColumn("Vendor", "Yageo");
  sess.findReplace("MPN", "RC0603", "AC0603");
  sess.setShow(sess.rows[0].key, "Vendor", true);
  assert.deepEqual([r1.parameters.MPN, r1.parameters.Vendor], ["RC0603-10K", undefined], "no mutation before apply");

  const prev = sess.preview();
  assert.ok(prev.changes.length >= 5);
  sess.setAccepted(prev.changes.find(c => c.rowKey === sess.rows[1].key && c.param === "MPN").id, false);
  assert.ok(sess.apply().applied >= 4);
  assert.deepEqual([r1.parameters.MPN, r2.parameters.MPN, r1.parameters.Vendor, r2.parameters.Vendor, r1.paramShow?.Vendor],
    ["AC0603-10K", "RC0603-10K", "Yageo", "Yageo", true]);

  // Rename/remove column + phantom empty-cell prune + inherited revert & targeted fillColumn
  const s2 = PM.createSession(project, {defs, scope: "parts"});
  s2.renameColumn("Vendor", "Manufacturer"); s2.removeColumn("Tolerance"); s2.apply();
  assert.deepEqual([r1.parameters.Manufacturer, r1.parameters.Vendor, r1.parameters.Tolerance], ["Yageo", undefined, undefined]);

  r1.parameters = {Tolerance: "0.1%"}; r2.parameters = {};
  const s3 = PM.createSession(project, {defs, scope: "parts"});
  const [k1, k2] = [sch1.id + ":" + r1.id, sch2.id + ":" + r2.id];
  s3.set(k1, "TempNote", "draft"); s3.set(k1, "TempNote", "");
  assert.equal(s3.preview().changes.length, 0, "clearing empty cell leaves no phantom add");
  s3.set(k1, "MPN", "ALT-MPN"); assert.equal(s3.preview().summary.total, 1);
  s3.set(k1, "MPN", "RC0603-10K"); assert.equal(s3.preview().summary.total, 0, "reverting to libValue prunes change");
  s3.remove(k1, "Tolerance");
  assert.deepEqual([s3.currentCell(k1, "Tolerance").value, s3.currentCell(k1, "Tolerance").inherited], ["1%", true]);
  assert.equal(s3.fillColumn("Site", "EU", [k2]), 1);
  assert.deepEqual([s3.currentCell(k2, "Site").value, s3.currentCell(k1, "Site").value], ["EU", ""]);

  // Documents scope (doc.parameters sync) & Project scope
  sch1.parameters = {LegacyRev: "A"};
  const docSess = PM.createSession(project, {defs, scope: "documents"});
  docSess.set(docSess.rows[0].key, "Author", "Ada");
  docSess.set(docSess.rows[0].key, "LegacyRev", "B");
  const docRes = docSess.apply();
  assert.deepEqual([sch1.sheet.params.Author, sch1.sheet.params.LegacyRev, sch1.parameters.LegacyRev], ["Ada", "B", "B"]);
  assert.ok(docRes.touchedScopes.some(t => t.doc === sch1 && t.fields.includes("parameters")));
  // Array-shaped doc.parameters is never corrupted into an indexed object on remove.
  sch2.parameters = [{name: "Keep", value: "1"}];
  const arrSess = PM.createSession(project, {defs, scope: "documents"});
  arrSess.remove(sch2.id, "Keep"); arrSess.apply();
  assert.ok(Array.isArray(sch2.parameters));

  const projSess = PM.createSession(project, {defs, scope: "project"});
  projSess.addColumn("ProjectRev"); projSess.set(projSess.rows[0].key, "ProjectRev", "2.1"); projSess.apply();
  assert.equal(project.parameters.ProjectRev, "2.1");
}

// ============================================================================
// 6a. Point-to-point auto-wire (detour, off-grid jogs, cached obstacles)
// ============================================================================
{
  const {project, sch, defs} = makeProject("AutoWire");
  const assertOrtho = (pts, from, to, label) => {
    assert.ok(pts.length >= 2 && A.same(pts[0], from) && A.same(pts.at(-1), to), label + " endpoints");
    for (let i = 1; i < pts.length; i++)
      assert.ok(Math.abs(pts[i][0] - pts[i - 1][0]) < 1e-4 || Math.abs(pts[i][1] - pts[i - 1][1]) < 1e-4, label + " ortho");
  };
  sch.items.push(A.instantiate(project, R_DEF, [15.24, 0]));
  const detour = AW.route(sch, defs, [0, 0], [30.48, 0]);
  assertOrtho(detour, [0, 0], [30.48, 0], "detour");
  assert.ok(detour.length > 2, "detours around obstacle");

  const fromOff = [1.5, 0.3], toOff = [10.4, 5.2];
  const pts1 = AW.route(sch, defs, fromOff, toOff, {grid: 1.27});
  assertOrtho(pts1, fromOff, toOff, "off-grid");
  assert.deepEqual(AW.route(sch, defs, fromOff, toOff, {grid: 1.27, obstacles: AW.prepareObstacles(sch, defs, 1.27)}), pts1);
  assertOrtho(AW.route(sch, defs, [0.1, 0.2], [0.4, 0.5], {grid: 1.27}), [0.1, 0.2], [0.4, 0.5], "same-cell");
}

// ============================================================================
// 6b. Smart paste between ports, sheet entries, net labels, offsheet & power
// ============================================================================
{
  const {project, sch, defs} = makeProject("SmartPaste");
  const clipPorts = {kind: "schematic", origin: [0, 0], items: [
    S.make("port", [0, 0], {text: "SDA", io: "bidirectional"}), S.make("port", [0, 5.08], {text: "SCL", io: "input"})
  ]};
  assert.deepEqual(PS.smartBuild(project, sch, clipPorts, defs, {targetKind: "netlabel"}).items.map(i => i.text), ["SDA", "SCL"]);

  const sym = PS.smartBuild(project, sch, clipPorts, defs, {targetKind: "sheetsymbol", symbolName: "I2C"}).items.find(i => i.kind === "sheetsymbol");
  assert.deepEqual(sym.entries.map(e => e.name), ["SDA", "SCL"]);
  PS.smartBuild(project, sch, {kind: "schematic", origin: [0, 0], items: [S.make("port", [0, 0], {text: "INT", io: "output"})]}, defs, {targetKind: "sheetentries", symbol: sym}).apply();
  assert.deepEqual(sym.entries.map(e => e.name), ["SDA", "SCL", "INT"]);

  const back = PS.smartBuild(project, sch, {kind: "schematic", origin: [0, 0], items: [sym]}, defs, {targetKind: "port", withWires: true});
  assert.deepEqual(back.items.filter(i => i.kind === "port").map(p => p.text), ["SDA", "SCL", "INT"]);
  assert.equal(back.items.filter(i => i.kind === "wire").length, 3);

  const clipLbl = {kind: "schematic", origin: [0, 0], items: [nl(0, 0, "VCC_3V3")]};
  for (const [kind, opts] of [["offsheet", {targetKind: "offsheet", io: "output"}], ["power", {targetKind: "power"}]]) {
    const it = PS.smartBuild(project, sch, clipLbl, defs, opts).items[0];
    assert.deepEqual([it.kind, it.text], [kind, "VCC_3V3"]);
  }
}

// ============================================================================
// 6c–6e. Compile masks, Blankets, Mirroring, Altium & Format-2 round-trip
// ============================================================================
{
  const {project, sch, defs} = makeProject("Directives");
  const rLive = Object.assign(A.instantiate(project, R_DEF, [10.16, 10.16]), {ref: "R1"});
  const rMask = Object.assign(A.instantiate(project, R_DEF, [50.8, 10.16]), {ref: "R2"});
  const wMask = wire([40.64, 10.16], [60.96, 10.16]), nlMask = nl(50.8, 10.16, "MASKED_NET");
  const mask = S.make("compilemask", [38, 0], {w: 30, h: 20, text: "DNI"});
  sch.items.push(rLive, rMask, wMask, nlMask, mask);

  const masked = S.maskedIds(sch, defs);
  assert.ok(masked.has(rMask.id) && masked.has(wMask.id) && masked.has(nlMask.id) && !masked.has(rLive.id));
  {
    // Only what would compile is left out: a note, a text and a drawn line in the mask are not.
    const clean = A.project("Opened", [R_DEF]), d = clean.documents.find(x => x.kind === "schematic"), cdefs = defsOf(clean), held = globalThis.WaffleNavHost;
    const m = S.make("compilemask", [0, 0], {w: 30, h: 20, text: "A caption much longer than its mask"});
    d.items.push(nl(10, 10, "IN"), {id: "t", kind: "label", x: 5, y: 5, text: "note"}, S.make("frame", [4, 4], {w: 5, h: 5, text: "n"}), {id: "g", kind: "graphic", points: [[3, 3], [6, 3]]}, m);
    const ids = () => S.maskedIds(d, cdefs);
    try {
      globalThis.WaffleNavHost = {project: () => clean}; WaffleUndoStore.reset(clean);
      assert.deepEqual([...ids()], [d.items[0].id]);
      assert.equal(ids(), ids(), "a file just opened is searched once");
      m.x = 40; assert.equal(ids().size, 0, "a dragged mask lets go before the edit is recorded");
      m.x = 0; assert.equal(ids().size, 1);
      assert.ok(S.box(m)[2] === 30 && S.maskCaptionAt(m).bounds[2] > 40, "a long caption is painted past the mask, not part of its box");
    } finally { globalThis.WaffleNavHost = held; WaffleUndoStore.reset(); }
  }
  assert.ok(!A.connectivity(sch, defs).nets.some(n => n.name === "MASKED_NET"));
  assert.ok(!WaffleHierarchy.compile(project, {defs}).nets.some(n => n.name === "MASKED_NET"));
  assert.ok(!WaffleERC.run(project, {defs}).messages.some(m => m.objectId === rMask.id || (m.text || "").includes("R2")), "ERC skips masked R2");

  const pcb = project.documents.find(d => d.kind === "pcb");
  pcb.items.push(
    Object.assign(A.instantiate(project, R_DEF, [10, 10]), {ref: "R1", value: "OLD", link: rLive.link}),
    Object.assign(A.instantiate(project, R_DEF, [20, 10]), {ref: "R2", value: "OLD", link: rMask.link})
  );
  const ecoRows = WaffleECO.preview(project, "*", pcb.id).eco.rows;
  assert.ok(ecoRows.some(r => r.component === "R1") && !ecoRows.some(r => r.component === "R2"));
  assert.ok(!WaffleBOM.collect(project, {source: "schematic"}).parts.some(p => p.ref === "R2"));
  mask.enabled = false;
  assert.ok(S.maskedIds(sch, defs).size === 0 && WaffleBOM.collect(project, {source: "schematic"}).parts.some(p => p.ref === "R2"));
  mask.enabled = true;

  // Blankets (rect & polygon): contains, perimeter, crossing wires, inspector/list translation, mirroring
  const blkRect = S.make("blanket", [5, 35], {w: 25, h: 12, text: "USB", netClass: "USB_DIFF"});
  const blkPoly = S.make("blanket", [5, 35], {points: [[5, 35], [30, 35], [30, 47], [5, 47]], text: "USB_P"});
  sch.items.push({...wire([10.16, 40.64], [25.4, 40.64]), net: "USB_DP"}, {...wire([0, 43], [100, 43]), net: "USB_CROSS"},
    {...wire([10.16, 70], [25.4, 70]), net: "OTHER"}, blkRect, blkPoly);
  assert.ok(S.blanketContains(blkRect, [15, 40.64]) && !S.blanketContains(blkRect, [15, 70]) && S.blanketContains(blkPoly, [15, 40.64]) && S.blanketPerimeter(blkRect, [5, 40], 0.5));
  assert.deepEqual([...S.blanketNets(sch, defs, blkRect).nets].sort(), ["USB_CROSS", "USB_DP"]);
  assert.deepEqual([...S.blanketNets(sch, defs, blkPoly).nets].sort(), ["USB_CROSS", "USB_DP"]);
  assert.deepEqual([S.grips(blkRect).length, S.grips(blkPoly).length], [8, 0]);

  PE.applyField(sch, project, [blkPoly.id], "x", 15, defs);
  close(blkPoly.x, 15); close(blkPoly.points[0][0], 15);
  PL.apply(sch, defs, [blkPoly.id], "y", "45");
  close(blkPoly.y, 45); close(blkPoly.points[2][1], 57);
  WaffleSchPlace.transformItems(sch, defs, [blkPoly.id], "x");
  const mb = A.bounds(blkPoly.points);
  close(blkPoly.x, mb[0]); close(blkPoly.y, mb[1]); close(blkPoly.w, mb[2] - mb[0]); close(blkPoly.h, mb[3] - mb[1]);
  A.moveItem(blkPoly, 5 - blkPoly.x, 35 - blkPoly.y);

  // Rect compilemask, rect blanket & directive mirror cleanly about an explicit axis
  const mCm = S.make("compilemask", [0, 0], {w: 10, h: 10}), mBl = S.make("blanket", [20, 0], {w: 10, h: 10}), mDir = S.make("directive", [35, 0], {directiveKind: "netClass", netClass: "PWR"});
  const mSch = A.sheet("schematic", "MirrorTest"); mSch.items.push(mCm, mBl, mDir);
  assert.equal(WaffleSchPlace.transformItems(mSch, new Map(), [mCm.id, mBl.id, mDir.id], "x", [20, 0]).items.length, 3);
  assert.deepEqual([mCm.x, mBl.x, mDir.x], [30, 10, 5]);

  // Altium import (Records 22, 211, 225) & Format-2 native round-trip
  const altRead = WaffleSCH.read("Directives.SchDoc", null, [
    "|RECORD=31|FontIdCount=1|Size1=10|FontName1=Arial",
    "|RECORD=22|Location.X=100|Location.Y=100|Symbol=3|SuppressAll=F|SpecificViolation=floatingInputs,unconnectedPins",
    "|RECORD=211|Location.X=10|Location.Y=20|Corner.X=60|Corner.Y=50|Collapsed=F",
    "|RECORD=225|Location.X=100|Location.Y=20|Corner.X=150|Corner.Y=60"
  ].join("\n")).documents[0];
  assert.ok(altRead.items.some(i => i.kind === "noerc" && i.symbol === "circle" && i.checks?.includes("floatingInputs")));
  assert.ok(altRead.items.some(i => i.kind === "compilemask" && i.w > 0) && altRead.items.some(i => i.kind === "blanket" && i.w > 0));

  sch.items.push(S.make("noerc", [10.16, 20.32], {checks: ["floatingInputs"], symbol: "checkbox", color: "#2266aa"}));
  const rtSch = A.validate(nativeRoundTrip(project)).documents.find(d => d.kind === "schematic");
  assert.ok(rtSch.items.some(i => i.kind === "compilemask" && i.text === "DNI"));
  assert.ok(rtSch.items.some(i => i.kind === "blanket" && i.netClass === "USB_DIFF"));
  assert.ok(rtSch.items.some(i => i.kind === "noerc" && i.checks?.[0] === "floatingInputs" && i.symbol === "checkbox"));
}

// ============================================================================
// 6f. Separate visible, snap and electrical grids
// ============================================================================
{
  const {project, sch, defs} = makeProject("Grids");
  Object.assign(sch, {grid: 1.27, visibleGrid: 5.08, visibleGridStyle: "dots", electricalGrid: 2.0, electricalGridOn: true, snapGridOn: true});
  const rtSch = A.validate(nativeRoundTrip(project)).documents.find(d => d.kind === "schematic");
  assert.deepEqual([rtSch.grid, rtSch.visibleGrid, rtSch.visibleGridStyle, rtSch.electricalGrid, rtSch.electricalGridOn], [1.27, 5.08, "dots", 2.0, true]);

  const r = A.instantiate(project, R_DEF, [10.16, 10.16]); sch.items.push(r);
  const [pin1] = A.pins(r, R_DEF, "schematic");
  const {view} = mockCanvas(); view.fit(sch, defs);
  const probe = [pin1.at[0] + 1.5, pin1.at[1] + 0.1];
  assert.ok(A.same(view.snapPoint(sch, defs, probe), pin1.at), "electrical grid captures within 2mm");
  sch.electricalGrid = 0.5;
  assert.ok(!A.same(view.snapPoint(sch, defs, probe), pin1.at), "narrower radius does not capture");
  sch.electricalGrid = 2.0; sch.electricalGridOn = false;
  const sOff = view.snapPoint(sch, defs, probe);
  assert.ok(!A.same(sOff, pin1.at)); close(sOff[0], A.snap(probe[0], sch.grid));
  sch.snapGridOn = false;
  assert.equal(A.snapStep(sch), 0, "snapStep returns 0 when schematic snapGridOn is false");
  assert.equal(A.snap(probe[0], A.snapStep(sch)), probe[0]);
  const sFree = view.snapPoint(sch, defs, probe);
  close(sFree[0], probe[0]); close(sFree[1], probe[1]);
  sch.snapGridOn = true;
  assert.equal(A.snapStep(sch), sch.grid, "snapStep returns doc.grid when schematic snapGridOn is true");

  // Visible grid: 10 mil (0.254 mm) coarsens ×5 to 50 mil (1.27 mm), dots stay < spacing,
  // imported schDrawing.grid wins over doc.grid when doc.visibleGrid is unset, and prefs 0 vs 2.54.
  const gridRec = () => {
    const xs = [], rects = [];
    const ctx = {
      save(){}, restore(){}, beginPath(){}, stroke(){}, fill(){}, strokeRect(){}, fillRect(){},
      moveTo(x, y){ this._m = [x, y]; },
      lineTo(x, y){ if (this._m && Math.abs(this._m[0] - x) < 1e-6 && Math.abs(this._m[1] - y) > 1) xs.push(x); },
      rect(x, y, w, h){ rects.push([x, y, w, h]); },
      fillText(){}, setTransform(){}, getTransform(){ return null; }
    };
    return {ctx, xs, rects};
  };
  const g10 = gridRec();
  SA.page(g10.ctx, {...sch, grid: .254, visibleGrid: undefined, visibleGridStyle: "lines", sheet: {size: "A4", border: false, titleBlock: "none"}}, 8, true, [0, 0, 10, 10], project);
  const ux10 = [...new Set(g10.xs.map(v => +v.toFixed(4)))].sort((a, b) => a - b);
  assert.ok(ux10.length >= 4, "10 mil coarsened grid draws vertical lines");
  close(ux10[1] - ux10[0], 1.27, 1e-3);

  const gDot10 = gridRec();
  SA.page(gDot10.ctx, {...sch, grid: .254, visibleGrid: undefined, visibleGridStyle: "dots", sheet: {size: "A4", border: false, titleBlock: "none"}}, 40, true, [0, 0, 2, 2], project);
  assert.ok(gDot10.rects.length > 0 && gDot10.rects.every(([, , w, h]) => w < .1 && h < .1), "10 mil dot size stays strictly smaller than spacing");

  const gImp = gridRec();
  SA.page(gImp.ctx, {...sch, grid: 1.27, visibleGrid: undefined, visibleGridStyle: "lines", schDrawing: {width: 100, height: 100, grid: 5.08, border: false}}, 4, true, [0, 0, 30, 30], project);
  const uxImp = [...new Set(gImp.xs.map(v => +v.toFixed(4)))].sort((a, b) => a - b);
  assert.ok(uxImp.length >= 3);
  close(uxImp[1] - uxImp[0], 5.08, 1e-3);

  assert.equal(WafflePrefs.sheetDefaults({kind: "schematic", grid: 1.27, items: []}).visibleGrid, undefined, "default schematic.visibleGrid=0 tracks snap grid");
  WafflePrefs.set("schematic.visibleGrid", 2.54);
  try {
    assert.equal(WafflePrefs.sheetDefaults({kind: "schematic", grid: 1.27, items: []}).visibleGrid, 2.54, "explicit schematic.visibleGrid=2.54 is applied");
  } finally {
    WafflePrefs.reset(["schematic.visibleGrid"]);
  }
}

// ============================================================================
// 6g. Sheet templates & title blocks (capture, preserveTitle true/false, user/project list, infinite, ISO/custom render)
// ============================================================================
{
  const {project, sch: sch1} = makeProject("Templates");
  const sch2 = A.sheet("schematic", "Sheet 2");
  sch2.sheet = {size: "A4", orientation: "landscape", titleBlock: "standard", params: {Title: "Power Stage", DocumentNumber: "SCH-02"}};
  project.documents.push(sch2);
  sch1.sheet = {
    size: "A3", orientation: "landscape", titleBlock: "custom", border: true, showZones: false,
    params: {Title: "Top Sheet", DocumentNumber: "SCH-01", Company: "Acme Corp", Revision: "B"},
    customTitleBlock: {w: 100, h: 30, fields: [
      {label: "Title", value: "=Title", x: 0, y: 0, w: 70, h: 15, bold: true},
      {label: "Company", value: "=Company", x: 0, y: 15, w: 70, h: 15},
      {label: "Rev", value: "=Revision", x: 70, y: 0, w: 30, h: 30}
    ]}
  };
  const tpl = ST.capture(sch1, "Acme A3");
  assert.deepEqual([tpl.name, tpl.sheet.size, tpl.sheet.titleBlock], ["Acme A3", "A3", "custom"]);

  // Apply preserving per-sheet Title & DocumentNumber (preserveTitle: true)
  assert.equal(ST.applyToProject(project, tpl, {preserveTitle: true}).length, 2);
  assert.deepEqual([sch2.sheet.size, sch2.sheet.titleBlock, sch2.sheet.showZones, sch2.sheet.params.Company, sch2.sheet.params.Title, sch2.sheet.params.DocumentNumber],
    ["A3", "custom", false, "Acme Corp", "Power Stage", "SCH-02"]);

  // Custom & ISO 7200 title blocks render resolved text; zoneOf honors border/showZones; infinite renders custom
  const g1 = mockCanvas(); SA.page(g1.ctx, sch2, 4, null, null, project);
  assert.ok(g1.texts.some(t => t.text === "Power Stage") && g1.texts.some(t => t.text === "Acme Corp"));
  assert.equal(SA.zoneOf(sch2, [50, 50]), "", "zoneOf empty when showZones:false");
  sch2.sheet.showZones = true; assert.ok(SA.zoneOf(sch2, [50, 50]).length >= 2);
  sch2.sheet.border = false; assert.equal(SA.zoneOf(sch2, [50, 50]), "", "zoneOf empty when border:false");
  const gInf = mockCanvas(); SA.page(gInf.ctx, {...sch1, sheet: {...sch1.sheet, infinite: true, titleBlock: "custom"}}, 4, null, null, project);
  assert.ok(gInf.texts.some(t => t.text === "Top Sheet"), "infinite sheet renders custom title block");
  sch2.sheet.border = true; sch2.sheet.titleBlock = "iso";
  const g2 = mockCanvas(); SA.page(g2.ctx, sch2, 4, null, null, project);
  assert.ok(g2.texts.some(t => t.text === "Power Stage") && g2.texts.some(t => t.text === "SCH-02"));

  // preserveTitle: false replaces per-sheet Title/DocumentNumber
  ST.applyToProject(project, tpl, {preserveTitle: false});
  assert.deepEqual([sch2.sheet.params.Title, sch2.sheet.params.DocumentNumber, sch2.sheet.params.Company], [undefined, undefined, "Acme Corp"]);

  // saveUserTemplate / deleteUserTemplate / list(project) & capture on infinite sheet
  project.sheetTemplates = [{id: "proj-tpl", name: "Proj Tpl", sheet: {size: "A4"}}];
  ST.saveUserTemplate(tpl);
  try {
    const listed = ST.list(project);
    assert.ok(listed.some(t => t.builtin) && listed.some(t => t.id === "proj-tpl" && t.source === "project") && listed.some(t => t.id === tpl.id && t.source === "user"));
  } finally { ST.deleteUserTemplate(tpl.id); }
  assert.equal(ST.list(project).some(t => t.id === tpl.id), false);
  const infTpl = ST.capture({kind: "schematic", sheet: {infinite: true, titleBlock: "none"}}, "Inf");
  assert.deepEqual(infTpl.sheet, {infinite: true, titleBlock: "none"});
}

// ============================================================================
// 6h. Special strings on canvas (nested, cycle-safe, toggle, netlabel guard, =VariantName, dot grid)
// ============================================================================
{
  const {project, sch, defs} = makeProject("SpecialStrings");
  project.parameters = {Company: "Waffle Labs", Nested: "=Company", LoopA: "=LoopB", LoopB: "=LoopA"};
  sch.sheet = {size: "A4", orientation: "landscape", titleBlock: "standard", params: {Title: "Main Controller", Revision: "3.0"}};
  assert.deepEqual(
    ["=Title", "=Nested", "=SheetNumber", "=SheetTotal", "=LoopA"].map(s => SA.resolveSpecialStrings(s, project, sch)),
    ["Main Controller", "=Company", "1", "1", "=LoopB"]
  );

  const libDef = {...R_DEF, id: "std-r-libparam", parameters: {LibSpec: "0603-1%"}};
  project.library.push(libDef); defs.set(libDef.id, libDef);
  const r = Object.assign(A.instantiate(project, libDef, [30.48, 30.48]), {value: "=LibSpec", parameters: {Tag: "=Company"}, paramShow: {Tag: true}});
  sch.items.push({id: A.id(), kind: "label", x: 10.16, y: 10.16, text: "=Title"}, S.make("textframe", [20.32, 10.16], {w: 40, h: 12, text: "Rev =Revision"}), nl(10.16, 20.32, "=Title"), r);

  SA.setProject(project); SA.convertSpecialStrings(true);
  const gOn = mockCanvas(); gOn.view.fit(sch, defs); gOn.view.render(sch, defs, {project});
  const vals = gOn.texts.map(t => t.text);
  assert.ok(["Main Controller", "0603-1%", "Waffle Labs", "=Title"].every(v => vals.includes(v)) && vals.some(t => t.includes("Rev 3.0")));

  WafflePrefs.set("schematic.convertSpecialStrings", false);
  try { assert.deepEqual([SA.convertSpecialStrings(), SA.displayText("=Title", sch, project)], [false, "=Title"]); }
  finally { WafflePrefs.set("schematic.convertSpecialStrings", true); }

  // Aliases (=SheetCount, =Variant, =VariantName, =CompanyName), non-special `=`, dot grid
  const v = V.create(project, {name: "LowPower"}); V.setActive(project, v.id);
  assert.deepEqual(
    ["=SheetCount", "=Variant", "Build: =VariantName", "=CompanyName", "V=IR and Gain = 10"].map(s => SA.resolveSpecialStrings(s, project, sch)),
    ["1", "LowPower", "Build: LowPower", "Waffle Labs", "V=IR and Gain = 10"]
  );
  const gDots = mockCanvas(); SA.page(gDots.ctx, {...sch, visibleGridStyle: "dots"}, 4, null, true, project);
  assert.ok(gDots.rects.length > 0);
}

// ============================================================================
// 7. Harness connector resize via pcb-edit & pcb-list reflows attached wires
// ============================================================================
{
  const {project, sch, defs} = makeProject("HarnessResizeReflow");
  const hc = S.make("harnessconnector", [10.16, 10.16], {harnessType: "SPI", side: "left", entries: [
    {id: A.id(), name: "SCK", side: "right", offset: 2.54}, {id: A.id(), name: "MOSI", side: "right", offset: 5.08}
  ]});
  const e0 = WaffleSchHarness.entryPoint(hc, hc.entries[0]);
  const w0 = wire(e0.slice(), [e0[0] + 10.16, e0[1]]);
  sch.items.push(hc, w0);

  const t1 = new Set();
  PE.applyField(sch, project, [hc.id], "w", hc.w + 5.08, defs, {touched: t1});
  close(w0.points[0][0], WaffleSchHarness.entryPoint(hc, hc.entries[0])[0]);
  assert.ok(t1.has(w0));

  const t2 = new Set();
  PL.apply(sch, defs, [hc.id], "w", String(hc.w + 5.08), {unit: "mm", touched: t2});
  close(w0.points[0][0], WaffleSchHarness.entryPoint(hc, hc.entries[0])[0]);
  assert.ok(t2.has(w0));
}

require("../support/async-suite.cjs")(async () => {
  for (const changed of [false, true]) {
    const {project, sch, defs} = makeProject();
    let revision = 0, picks = 0, writes = 0;
    AW.attach({doc:() => sch, project:() => project, defs:() => defs, revision:() => revision,
      async pickPoint() {
        if (!picks++) return [0, 0];
        if (changed) { sch.items.push(A.instantiate(project, R_DEF, [15.24, 0])); revision++; }
        return [30.48, 0];
      },
      edit(fn) { writes++; fn(); }});
    await AW.run();
    assert.equal(writes, changed ? 0 : 1, "a route cannot use obstacles from an earlier revision");
  }
  console.log("sch-authoring-section6 ok");
});
