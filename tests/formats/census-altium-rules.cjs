"use strict";
// The Altium import census (tests/e2e/census-altium.cjs) for the source fields it used to leave unmapped
// or lost, and the importer's side of them (app/packages/import-export-altium/pcb-import.js).
//
// 1. On the vendored boards every one of those rows is accounted for: held, reported by an import note,
//    or outside a design's meaning.
// 2. Each new comparison rejects a value: the census is run again with one source field changed, one
//    import note removed or one model value changed, and the row fails. Rules that are an unconditional
//    outside reason (Nets6 LOOPREMOVAL, the impedance formulas, the drill-drawing symbol settings, the
//    FN/FV tool options, the Teardrops dialog settings, PadViaLibrary and its cache) have nothing to reject.
// 3. The importer: mechanical layers above 16 keep their layer and their name, a track's and an arc's union word
//    put them in a union, and a component's Footprint parameter rows are counted in the notes.
//
// 4. Libraries: the same for a PcbLib, with a binary one made here.
//
// Fixtures: tests/fixtures/altium/pidp11-io-expander (PiDP-11 I/O Expander, BSD-2-Clause) and pairs-xsignals.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const C = require("../e2e/census-altium.cjs");

function load(id) {
  const fixture = C.FIXTURES.find(f => f.id === id);
  const files = fixture.files.map(f => ({name:path.basename(f), bytes:new Uint8Array(fs.readFileSync(path.join(root, f)))}));
  return {files, entries:C.census(files), imported:WaffleTranslators.import(files, {name:id, source_rules:"use"})};
}
const boards = {pidp:load("altium-pidp11"), pairs:load("altium-pairs-xsignals")};
const pcbOf = imported => imported.model.documents.find(d => d.kind === "pcb");
const rowOf = (rows, id) => rows.find(r => r.id === id) || assert.fail("no census row " + id);
// A deep copy that keeps typed arrays: the census compares a Models/<n> record's raw bytes with the model's payload.
// (The JavaScriptCore shim's structuredClone is a JSON round trip, which turns a Uint8Array into a plain object.)
const copy = v => (ArrayBuffer.isView(v) ? v.slice() : Array.isArray(v) ? v.map(copy)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) : v);
// Run the census on a copy, changed by edit(entries, imported, board6 fields).
function census(board, edit) {
  const entries = copy(board.entries), imported = copy(board.imported);
  if (edit) edit(entries, imported, entries.find(e => e.kind === "Board6")?.fields);
  return C.account(entries, imported, board.files);
}
const dropNote = (imported, re) => {
  const keep = n => !re.test(n);
  imported.report.notes = (imported.report.notes || []).filter(keep);
  imported.model.importNotes = (imported.model.importNotes || []).filter(keep);
  const doc = pcbOf(imported); if (doc) doc.notes = doc.notes.filter(keep);
};
function rejects(board, id, edit, how = "lost") {
  const r = rowOf(census(board, edit), id);
  assert.ok(!r.pass && r.metric[how] > 0, id + " should fail (" + how + ") after the change: " + JSON.stringify(r.metric));
}

// ---------------------------------------------------------------- 1. accounted for on the vendored boards
const BOARD_ROWS = ["V9_MASTERSTACK_NAME", "V9_SUBSTACK<n>_NAME", "V9_SUBSTACK<n>_SERVICE", "V9_SUBSTACK<n>_TYPE", "V9_STACK_LAYER<n>_{substack}CONTEXT",
  "LAYERMASTERSTACK_V8NAME", "LAYERSUBSTACK_V8_<n>NAME", "LAYERSUBSTACK_V8_<n>SERVICE", "LAYERSUBSTACK_V8_<n>TYPE", "LAYER_V8_<n>_{substack}CONTEXT",
  "LAYER<n>MECHENABLED", "SURFACEMICROSTRIP_I", "SURFACEMICROSTRIP_W", "SYMMETRICSTRIPLINE_I", "SYMMETRICSTRIPLINE_W", "DRILLSYMBOLASENUM", "DRILLSYMBOLSIZE"];
const ROWS = {
  pidp:[...BOARD_ROWS, "V9_STACK_LAYER<n>_COPPERORIENTATION", "V9_STACKCUSTOMDATA", "LAYER_V8_<n>MECHKIND", "LAYER<n>MECHKIND", "MECHPAIR<n>L<n>", "VALUECOUNT",
    "FN#<n>", "FV#<n>", "TEARDROPPARAM_FLAGSEX", "TEARDROPPARAM_PERCENTFORVIAS_LENGTH"].map(f => "Board6." + f).concat(
    ["Nets6.LOOPREMOVAL", "Polygons6.POUROVERSTYLE", "Polygons6.OPTIMALVOIDROTATION", "PadViaLibrary", "PadViaLibrary.PADVIALIBRARY.LIBRARYID", "PadViaLibraryCache",
      ...["NAMEAUTOPOSITION", "COMMENTAUTOPOSITION", "SOURCEHIERARCHICALPATH", "SOURCEFOOTPRINTLIBRARY", "SOURCECOMPONENTLIBRARY", "SOURCELIBREFERENCE",
        "SOURCEDESCRIPTION", "FOOTPRINTDESCRIPTION", "SOURCECOMPLIBIDENTIFIERKIND", "SOURCECOMPLIBRARYIDENTIFIER"].map(f => "Components6." + f),
      "PrimitiveParameters/PRIMITIVEID.VARIANTGUID", "PrimitiveParameters/PRIMITIVEID.APPURTENANCE", "ComponentBodies6.BODYPROJECTION", "Tracks6.KEEPOUT",
      "Regions6.UNIONINDEX", "ShapeBasedRegions6.UNIONINDEX", "Tracks6.UNIONINDEX", "Board6.LAYER<n>NAME", "Board6.LAYER_V8_<n>NAME"]),
  pairs:BOARD_ROWS.map(f => "Board6." + f).concat(["Nets6.LOOPREMOVAL", "Components6.NAMEAUTOPOSITION", "Components6.COMMENTAUTOPOSITION", "PadViaLibrary",
    ...["CHECKXSIGNALS", "CHECKDIFFPAIRVSDIFFPAIR", "CHECKOTHERS"].map(f => "Rules6/RULEKIND=MatchedLengths." + f)]),
};
const baseline = {pidp:census(boards.pidp), pairs:census(boards.pairs)};
for (const [name, ids] of Object.entries(ROWS)) for (const id of ids) {
  const r = rowOf(baseline[name], id);
  assert.ok(r.pass, name + " " + id + " is accounted for: " + JSON.stringify(r.metric) + " " + (r.detail || []).join("; "));
}
// How each is accounted for, where that is the point.
const metric = (name, id) => rowOf(baseline[name], id).metric;
assert.equal(metric("pidp", "Polygons6.POUROVERSTYLE").reported, 2, "style 2 (same-net polygons only) is reported: pourOverSameNet cannot hold it");
assert.equal(metric("pidp", "Board6.LAYER<n>MECHKIND").reported, 7, "the seven mechanical layer kinds are reported");
assert.equal(metric("pidp", "Components6.SOURCELIBREFERENCE").reported, 23);
assert.equal(metric("pairs", "Rules6/RULEKIND=MatchedLengths.CHECKXSIGNALS").held, 1);
// The copy keeps the embedded models' bytes: all 12 payload streams are found, and none without the model's payload.
assert.equal(metric("pidp", "Models/<n>").held, 12);

// ---------------------------------------------------------------- 2. each comparison rejects a value
const {pidp, pairs} = boards;
const key = (fields, re) => Object.keys(fields).find(k => re.test(k)) || assert.fail("no field " + re);
rejects(boards.pidp, "Board6.3DCONFIGURATION", (e, imported) => { pcbOf(imported).stackup.layers.findLast(l => l.type === "Overlay").color = "#123456"; });
rejects(pidp, "Models/<n>", (e, i) => { for (const m of pcbOf(i).bodyModels) delete m.zlib; });
rejects(pidp, "Board6.V9_MASTERSTACK_NAME", (e, i, b) => { b.V9_MASTERSTACK_NAME = "Rigid core"; });
rejects(pidp, "Board6.V9_SUBSTACK<n>_SERVICE", (e, i, b) => { b.V9_SUBSTACK0_SERVICE = "TRUE"; });
rejects(pidp, "Board6.V9_SUBSTACK<n>_TYPE", (e, i, b) => { b.V9_SUBSTACK0_TYPE = "2"; });
rejects(pidp, "Board6.V9_STACK_LAYER<n>_{substack}CONTEXT", (e, i, b) => { b[key(b, /^V9_STACK_LAYER0_\{.*\}CONTEXT$/)] = "1"; });
for (const id of ["Board6.V9_STACKCUSTOMDATA", "Board6.V9_STACK_LAYER<n>_COPPERORIENTATION"])
  rejects(pidp, id, (e, i) => dropNote(i, /Layer Stack Manager/));
rejects(pidp, "Board6.LAYER<n>MECHKIND", (e, i) => dropNote(i, /^Mechanical layer kinds/));
rejects(pidp, "Board6.LAYER<n>MECHKIND", (e, i, b) => { b.LAYER57MECHKIND = "Sheet"; });  // a kind the note does not name
rejects(pidp, "Board6.MECHPAIR<n>L<n>", (e, i) => dropNote(i, /^Mechanical layer pairs/));
// An enabled mechanical layer is outside only while nothing lies on it; its name must be kept when something does.
rejects(pidp, "Board6.LAYER<n>NAME", (e, i) => { delete pcbOf(i).layerNames["Mechanical 2"]; });
rejects(pidp, "Board6.LAYER<n>MECHENABLED", e => { e.find(x => x.kind === "Tracks6").fields.LAYER = "mech3"; });
// The 18 silkscreen regions of union 8 hold it in one unionId. A member without it, or with another, is lost; so is a
// unionId on an object the source has in no union.
assert.equal(metric("pidp", "Regions6.UNIONINDEX").held, 24);
const members = i => pcbOf(i).items.filter(x => x.unionId);
for (const id of ["Regions6.UNIONINDEX", "ShapeBasedRegions6.UNIONINDEX"]) {
  rejects(pidp, id, (e, i) => { delete members(i)[3].unionId; });
  rejects(pidp, id, (e, i) => { members(i)[3].unionId = "union:another"; });
}
rejects(pidp, "Tracks6.UNIONINDEX", (e, i) => { pcbOf(i).items.find(x => x.kind === "track").unionId = members(i)[0].unionId; });
// Mechanical 6 holds only the 3D bodies: its name is reported, and lost without the note.
rejects(pidp, "Board6.LAYER<n>NAME", (e, i) => dropNote(i, /hold only 3D bodies/));
rejects(pidp, "Components6.COMMENTAUTOPOSITION", (e, i) => dropNote(i, /autoposition/));
rejects(pidp, "Components6.SOURCELIBREFERENCE", (e, i) => dropNote(i, /library links/));
rejects(pidp, "Components6.SOURCEHIERARCHICALPATH", e => { e.find(x => x.kind === "Components6").fields.SOURCEHIERARCHICALPATH = "Top\\Channel1"; }, "unmapped");
// Styles 0 and 1 are held by pourOverSameNet, exactly; style 2 only by its note, whatever the provenance keeps.
assert.ok(rowOf(census(pidp, e => { for (const x of e) if (x.kind === "Polygons6") x.fields.POUROVERSTYLE = "0"; }), "Polygons6.POUROVERSTYLE").pass, "style 0 is pourOverSameNet false");
rejects(pidp, "Polygons6.POUROVERSTYLE", e => { e.find(x => x.kind === "Polygons6").fields.POUROVERSTYLE = "1"; });
rejects(pidp, "Polygons6.POUROVERSTYLE", (e, i) => dropNote(i, /same-net polygons only/));
rejects(pidp, "Polygons6.OPTIMALVOIDROTATION", (e, i) => dropNote(i, /Optimal Void Rotation/));
rejects(pairs, "Rules6/RULEKIND=MatchedLengths.CHECKXSIGNALS", e => { e.find(x => /MatchedLengths/.test(x.kind)).fields.CHECKXSIGNALS = "FALSE"; });
rejects(pairs, "Rules6/RULEKIND=MatchedLengths.CHECKOTHERS", e => { e.find(x => /MatchedLengths/.test(x.kind)).fields.SCOPE1EXPRESSION = "InNetClass('PCIE')"; });
// The clearance matrix: a cell equal to the rule's gap is held, one Waffle does not have is not.
{
  const rule = e => e.find(x => x.kind === "Rules6/RULEKIND=Clearance" && x.fields.NAME);
  const gap = pcbOf(pidp.imported) && pidp.imported.model.rules.list.find(r => r.type === "clearance" && r.origin?.kind === "import").gap;
  const same = "ClearanceObj_Track-ClearanceObj_Via:" + Math.round(gap / (.0254 / 10000));
  assert.ok(rowOf(census(pidp, e => { rule(e).fields.OBJECTCLEARANCES = same; }), "Rules6/RULEKIND=Clearance.OBJECTCLEARANCES").pass, "a cell at the gap is held");
  rejects(pidp, "Rules6/RULEKIND=Clearance.OBJECTCLEARANCES", e => { rule(e).fields.OBJECTCLEARANCES = "ClearanceObj_Track-ClearanceObj_Via:99999"; });
  rejects(pidp, "Rules6/RULEKIND=Clearance.IGNOREPADTOPADCLEARANCEINFOOTPRINT", e => { rule(e).fields.IGNOREPADTOPADCLEARANCEINFOOTPRINT = "TRUE"; });
}
// Drill symbols: PiDP-11 has no Drill Manager table and asks for one (0), so there is nothing to keep. Symbols by size while the
// model holds a table, or a table the model does not hold, are lost.
assert.equal(metric("pidp", "Board6.DRILLSYMBOLASENUM").held, 1);
rejects(pidp, "Board6.DRILLSYMBOLASENUM", (e, i, b) => { b.DRILLSYMBOLASENUM = "1"; pcbOf(i).sourceDrillDrawing = {tools:[]}; });
rejects(pidp, "Board6.DRILLSYMBOLASENUM", e => { e.push({kind:"DrillManager", id:"DrillManager/Data#0", fields:{}, extra:{counted:true}}); });
// A line on the Keep-Out layer keeps out by its layer; the same line imported on copper does not.
rejects(pidp, "Tracks6.KEEPOUT", e => { const t = e.find(x => x.kind === "Tracks6" && x.fields.LAYER === "top"); t.fields.LAYER = "keepout"; });
rejects(pidp, "ComponentBodies6.BODYPROJECTION", e => { e.find(x => x.kind === "ComponentBodies6").fields.BODYPROJECTION = "1"; });
rejects(pidp, "PrimitiveParameters/PRIMITIVEID.VARIANTGUID", e => { e.find(x => x.kind === "PrimitiveParameters/PRIMITIVEID" && x.fields.APPURTENANCE).fields.VARIANTGUID = "{8A1E}"; });
rejects(pidp, "PrimitiveParameters/PRIMITIVEID.APPURTENANCE", e => {
  const h = e.find(x => x.kind === "PrimitiveParameters/PRIMITIVEID" && x.fields.APPURTENANCE); Object.assign(h.fields, {APPURTENANCE:"Footprint", VARIANTGUID:"Footprint", COUNT:"1"}); });

// A board made for the settings that no vendored board has. J1 is flipped, without a footprint name and, on the board, named j1; a pour
// takes its neck width from a rule; a power net's rule comes from the schematic; a clearance rule for one net is not imported; an
// internal plane has its pullback, the tracks that outline it and a split plane; one track has its own mask opening, one that of the rules; two
// components are one of the schematic, on a sheet that is repeated; a dimension has a string. maskRule: the board has a mask rule for all objects.
const make = (maskRule, more = {}) => {
  const R = WaffleAltiumRecords, text = rows => R.concatBytes(rows.map(r => R.textBlock("|" + r)));
  const wide = (i, s) => { const b = Buffer.alloc(10 + 2 * s.length); b.writeUInt32LE(i, 0); b.writeUInt32LE(2 + 2 * s.length, 4); b.write(s, 8, "utf16le"); return b; };
  const rules = [["Clearance", "Top gap", 3, "DifferentNets", "OnLayer('Top Layer')|GAP=12mil"], ["Clearance", "One net", 2, "SameNetOnly", "All|GAP=5mil|DEFINEDBYLOGICALDOCUMENT=TRUE"], ["Clearance", "Gap", 1, "DifferentNets", "All|GAP=8mil"],
    ["SupplyNets", "Supply", 1, "AnyNet", "InNet('GND')|VOLTAGE= 0.000|DEFINEDBYLOGICALDOCUMENT=TRUE"],
    ...(maskRule ? [["SolderMaskExpansion", "Mask", 1, "AnyNet", "All|EXPANSION=3mil"]] : [])];
  const plane = "PLANE1PULLBACK=30mil|PLANE1PULLBACK.LAYER=PLANE1|PLANE2PULLBACK=20mil|V9_STACK_LAYER5_NAME=Ground|V9_STACK_LAYER5_LAYERID=16842753|V9_STACK_LAYER5_PULLBACKDISTANCE=30mil|LAYER_V8_5NAME=Ground|LAYER_V8_5LAYERID=16842753|LAYER_V8_5PULLBACKDISTANCE=30mil";
  const edge = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]], corners = pts => pts.map(([x, y], i) => "KIND" + i + "=0|VX" + i + "=" + x + "mil|VY" + i + "=" + y + "mil").join("|");
  const mil = ([x, y]) => [x * .0254, -y * .0254], PLANE = 39, TOP = 1;
  // A round pad with a round hole that has the block of a slot and a corner radius, which it does not use.
  const pad = R.padRecord({x:3, y:-20, drill:.5, number:"1"}, {top:{w:1, h:1, shape:"roundrect", roundrectRadiusRatio:.25}}, 74, {net:0});
  pad.fill(0, pad.length - 596 + 532, pad.length - 596 + 564);
  const streams = {
    Board6:text([corners(edge) + "|LAYER1NAME=Top Layer|LAYER1PREV=0|LAYER1NEXT=39|LAYER39NAME=Ground|LAYER39PREV=1|LAYER39NEXT=32|LAYER32NAME=Bottom Layer|LAYER32PREV=39|LAYER32NEXT=0|" + plane]),
    Nets6:text(["NAME=GND|COLOR=255|OVERRIDECOLORFORDRAW=TRUE"]),
    Components6:text(["LAYER=TOP|X=500mil|Y=500mil|ROTATION=0|PATTERN=|SOURCEDESIGNATOR=J1|FLIPPED=TRUE|FLIPPINGCHANGED=TRUE|COMPONENTKIND=0|COMPONENTKINDVERSION2=0|COMPONENTKINDVERSION3=1",
      ...["R1A", "R1_CH2"].map((_, n) => "LAYER=TOP|X=" + (600 + 100 * n) + "mil|Y=800mil|ROTATION=0|PATTERN=R0402|SOURCEDESIGNATOR=R1|SOURCEUNIQUEID=\\CH" + n + "\\PARTONE")]),
    Polygons6:text(["LAYER=TOP|NET=0|POLYGONTYPE=Polygon|KEEPOUT=FALSE|UNIONINDEX=0|REMOVENECKS=TRUE|NECKWIDTHTHRESHOLD=5mil|NECKWIDTHFROMRULE=TRUE|" + corners([[100, 100], [300, 100], [300, 300], [100, 300]]),
      "LAYER=PLANE1|NET=0|POLYGONTYPE=Split Plane|" + corners([[500, 500], [900, 500], [900, 900], [500, 900]])]),
    Rules6:R.concatBytes(rules.map(([kind, name, priority, nets, scope]) => R.concatBytes([new Uint8Array([{Clearance:0, SolderMaskExpansion:10}[kind] ?? 60, 0]),
      R.textBlock("RULEKIND=" + kind + "|NAME=" + name + "|ENABLED=TRUE|PRIORITY=" + priority + "|NETSCOPE=" + nets + "|LAYERKIND=SameLayer|SCOPE2EXPRESSION=All|SCOPE1EXPRESSION=" + scope)]))),
    Tracks6:R.concatBytes([R.trackRecord(mil([100, 500]), mil([300, 500]), TOP, .25, {net:0}), ...edge.map((a, i) => R.trackRecord(mil(a), mil(edge[(i + 1) % 4]), PLANE, 1.524, {poly:0xfffe})), R.trackRecord(mil([100, 600]), mil([300, 600]), TOP, .25, {net:0})]),
    Texts6:R.concatBytes(["j1", "R1A", "R1_CH2"].map((text, n) => R.textRecord({text, x:12, y:-12 - 2 * n, size:1, width:.1}, 33, n, "designator", {owner:n}))),
    Pads6:pad,
    Regions6:R.contourRecord(11, TOP, [[[700, 100], [800, 100], [800, 200]].map(mil)], null, "V7_LAYER=TOP|NAME= |KIND=0|SUBPOLYINDEX=-1|UNIONINDEX=0|ARCRESOLUTION=0.5mil|ISSHAPEBASED=FALSE|CAVITYHEIGHT=0mil", false, {net:0}),
    WideStrings6:Buffer.concat(["j1", "R1A", "R1_CH2", "5.38 (cm)"].map((s, n) => wide(n, s))),
    Dimensions6:text(["OBJECTID=13|DIMENSIONKIND=6"]),
    ExtendedPrimitiveInformation:text(["PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Track|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL=4mil|PASTEMASKEXPANSIONMODE=None",
      "PRIMITIVEINDEX=5|PRIMITIVEOBJECTID=Track|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule",
      "PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Region|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL=5mil|PASTEMASKEXPANSIONMODE=None"]),
    ...more,
  };
  const cfb = CFB.utils.cfb_new();
  for (const [name, data] of Object.entries(streams)) CFB.utils.cfb_add(cfb, "/" + name + "/Data", data);
  // (The writer of the compound file signs it with a stream of its own.)
  const files = [{name:"Made.PcbDoc", bytes:new Uint8Array(CFB.write(cfb, {type:"array"}))}];
  return {files, entries:C.census(files).filter(e => !/Sh33tJ5$/.test(e.kind)), imported:WaffleTranslators.import(files, {name:"made", source_rules:"use"})};
};
const made = make(true);
{
  const rows = census(made), bad = rows.filter(r => !r.pass), m = id => rowOf(rows, id).metric;
  assert.deepEqual(bad.map(r => r.id + " " + (r.detail || [])[0]), [], "every row of the made board is accounted for");
  assert.equal(m("Rules6/RULEKIND=Clearance").held, 2, "the clearance rule for one net is not imported");
  assert.equal(m("Rules6/RULEKIND=Clearance.PRIORITY").held, 2);
  for (const id of ["Components6.FLIPPED", "Polygons6.NECKWIDTHFROMRULE", "Rules6/RULEKIND=SupplyNets.DEFINEDBYLOGICALDOCUMENT", "WideStrings6"])
    assert.equal(m(id).reported, 1, id + " is reported");
  assert.deepEqual([m("Components6.SOURCEDESIGNATOR").held, m("Components6.SOURCEDESIGNATOR").reported], [2, 1], "R1A and R1_CH2 are R1 of a repeated sheet");
  const of = (e, kind) => e.find(x => x.kind === kind).fields, item = (i, test) => pcbOf(i).items.find(test), ground = i => pcbOf(i).stackup.layers.find(l => l.type === "Plane");
  const list = i => i.model.rules.list, voidOf = i => item(i, x => x.planeVoid), [opened, ruled] = [.1016, .0762].map(v => i => item(i, x => x.kind === "track" && Math.abs(x.maskExpansion - v) < 1e-6));
  const reject = (id, edit) => rejects(made, id, edit);
  // A note that is gone, or that counts fewer records than the source has, reports nothing.
  for (const [id, note] of [["Components6.FLIPPED", /without a change of side/], ["Components6.SOURCEDESIGNATOR", /another designator/], ["Polygons6.NECKWIDTHFROMRULE", /neck width from a design rule/],
    ["Rules6/RULEKIND=SupplyNets.DEFINEDBYLOGICALDOCUMENT", /takes from the schematic/]]) reject(id, (e, i) => dropNote(i, note));
  reject("Components6.FLIPPED", e => { e.push({...e.find(x => x.kind === "Components6"), id:"Components6/Data#1"}); });
  reject("Components6.SOURCEDESIGNATOR", (e, i) => { item(i, x => x.kind === "part").ref = "J2"; });
  reject("Components6.SOURCEDESIGNATOR", e => { e.filter(x => x.kind === "Components6")[2].fields.SOURCEUNIQUEID = "\\CH1\\PARTTWO"; });
  reject("Components6.PATTERN", (e, i) => { for (const d of i.model.library) d.footprint.name = "Box"; });
  for (const k of ["COMPONENTKIND", "COMPONENTKINDVERSION<n>"]) reject("Components6." + k, (e, i) => { delete item(i, x => x.kind === "part").componentKind; });
  reject("Rules6/RULEKIND=Clearance.PRIORITY", (e, i) => { const [a, b] = list(i).filter(r => r.type === "clearance" && r.origin?.kind === "import"); [a.priority, b.priority] = [b.priority, a.priority]; });
  reject("Rules6/RULEKIND=Clearance.PRIORITY", (e, i) => { const own = list(i).filter(r => r.type === "clearance" && r.origin?.kind === "import"); own.sort((a, b) => b.priority - a.priority)[0].priority++; });
  reject("Tracks6.POLYGON", (e, i) => { delete voidOf(i).planeVoid; });
  reject("Tracks6.POLYGON", (e, i) => { ground(i).pullback = .254; });
  for (const f of ["PLANE<n>PULLBACK", "V9_STACK_LAYER<n>_PULLBACKDISTANCE", "LAYER_V8_<n>PULLBACKDISTANCE"]) reject("Board6." + f, (e, i) => { ground(i).pullback = .254; });
  for (const f of ["PLANE<n>PULLBACK", "V9_STACK_LAYER<n>_PULLBACKDISTANCE", "LAYER_V8_<n>PULLBACKDISTANCE"]) reject("Board6." + f, (e, i) => { item(i, x => x.powerPlane).boardClearance = .508; });
  for (const [f, k, v] of [["SLOTSIZE", "slotLength", 2], ["SLOTROTATION", "slotAngle", 45], ["TOPCORNERRADIUS", "roundrectRadiusRatio", .25]])
    reject("Pads6." + f, (e, i) => { item(i, x => x.kind === "pad")[k] = v; });
  for (const f of ["COLOR", "OVERRIDECOLORFORDRAW"]) for (const colours of [undefined, {GND:"#0000ff"}]) reject("Nets6." + f, (e, i) => { pcbOf(i).netColors = colours; });
  reject("Nets6.COLOR", e => { of(e, "Nets6").OVERRIDECOLORFORDRAW = "FALSE"; });   // the copper has the layer's colour
  reject("Polygons6.KEEPOUT", (e, i) => { item(i, x => x.kind === "polygon" && !x.powerPlane).cutout = true; });
  reject("Polygons6.UNIONINDEX", (e, i) => { item(i, x => x.kind === "polygon" && !x.powerPlane).unionId = "union:another"; });
  reject("Board6.PLANE<n>PULLBACK.LAYER", (e, i, b) => { b["PLANE1PULLBACK.LAYER"] = "PLANE2"; });
  reject("WideStrings6", e => { e.splice(e.findIndex(x => x.kind === "Dimensions6"), 1); });
  reject("WideStrings6", e => { e.push({kind:"WideStrings6", id:"WideStrings6/Data#2", fields:{INDEX:2, TEXT:"a second"}, extra:{}}); });
  reject("ExtendedPrimitiveInformation.SOLDERMASKEXPANSION_MANUAL", (e, i) => { opened(i).maskExpansion = .2; });
  reject("ExtendedPrimitiveInformation.SOLDERMASKEXPANSIONMODE", (e, i) => { delete opened(i).maskExpansion; });
  reject("ExtendedPrimitiveInformation.SOLDERMASKEXPANSION_MANUAL", (e, i) => { delete item(i, x => x.maskExpansion === .127).maskExpansion; });  // of the region
  reject("ExtendedPrimitiveInformation.PASTEMASKEXPANSIONMODE", (e, i) => { opened(i).pasteExpansion = 0; });
  // An opening that follows the rules has the value of the board's rule for all objects, or Altium's default without one.
  const plain = make(false), byRule = (i, mm) => item(i, x => x.kind === "track" && x.maskExpansion === mm && x.pasteExpansion === 0);
  assert.ok(byRule(made.imported, .0762) && byRule(plain.imported, .1016));
  for (const [board, wrong] of [[made, .1016], [plain, .0762]])
    rejects(board, "ExtendedPrimitiveInformation.SOLDERMASKEXPANSIONMODE", (e, i) => { item(i, x => x.kind === "track" && x.pasteExpansion === 0).maskExpansion = wrong; });
  reject("ExtendedPrimitiveInformation.PASTEMASKEXPANSIONMODE", (e, i) => { ruled(i).pasteExpansion = .1; });
  reject("ExtendedPrimitiveInformation.SOLDERMASKEXPANSIONMODE", (e, i) => { delete ruled(i).maskExpansion; });
  reject("ExtendedPrimitiveInformation.TYPE", e => { of(e, "ExtendedPrimitiveInformation").TYPE = "Glue"; });
  reject("ExtendedPrimitiveInformation", e => { of(e, "ExtendedPrimitiveInformation").PRIMITIVEINDEX = "9"; });
}

// ---------------------------------------------------------------- 3. the importer
// The notes name the settings of the made board that Waffle does not keep, with their number, and none of them for a board without.
{
  const said = ["Components mirrored without a change of side in Altium, a mark Waffle does not keep. Their pads are mirrored as in Altium; check that the real part fits them (1).", "Components with another designator on the board than in the schematic, where the board's is kept (1).",
    "Pours that take their neck width from a design rule in Altium, kept as a fixed width (1)."];
  const notes = pcbOf(made.imported).notes, other = pcbOf(pidp.imported).notes;
  for (const n of said) assert.ok(notes.includes(n) && !other.some(o => o.startsWith(n.slice(0, 40))), n);
  // Only the rules that become rules of the board are counted, and none where the import leaves the source rules out.
  const directive = "Design rules that Altium takes from the schematic, kept as rules of the board alone (1).";
  const kept = WaffleTranslators.import(made.files, {name:"made", source_rules:"keep"});
  assert.deepEqual([made.imported, kept].map(i => i.model.importNotes.filter(n => /takes from the schematic/.test(n))), [[directive], []]);
  // A row of the mask settings is reported only when it is not read, or reaches no object.
  const omitted = (type, index = 0) => WafflePCB.read("Made.PcbDoc", new Map([...WaffleAltiumIO.streams(made.files[0].bytes), ["extendedprimitiveinformation/data",
    WaffleAltiumRecords.textBlock("|PRIMITIVEINDEX=" + index + "|PRIMITIVEOBJECTID=Track|TYPE=" + type + "|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL=4mil")]])).documents[0].notes.some(n => /^Mask and paste openings of single objects .* \(1\)\.$/.test(n));
  assert.deepEqual([omitted("Mask"), omitted("Glue"), omitted("Mask", 6)], [false, true, true]);
}
// A component's Footprint parameter rows are not kept; the notes count them.
{
  const name = "PiDP11IOExpander.PcbDoc", streams = WaffleAltiumIO.streams(pidp.files[0].bytes), enc = new TextEncoder();
  const frame = text => { const b = enc.encode(text + "\0"), out = new Uint8Array(4 + b.length); new DataView(out.buffer).setUint32(0, b.length, true); out.set(b, 4); return out; };
  const extra = [frame("|PRIMITIVEID=FPROW|ID=Component#0|APPURTENANCE=Footprint|VARIANTGUID=Footprint|COUNT=1"), frame("|NAME=Courtyard Clearance|VALUE=0.25mm")];
  const before = streams.get("primitiveparameters/data"), joined = new Uint8Array(before.length + extra.reduce((n, b) => n + b.length, 0));
  let at = 0; for (const b of [before, ...extra]) { joined.set(b, at); at += b.length; }
  streams.set("primitiveparameters/data", joined);
  const read = WafflePCB.read(name, streams), part = read.documents[0].items.find(i => i.sourceRecord === "components6/data#0");
  assert.ok(read.documents[0].notes.includes("Footprint parameters of components not kept (1)."), "the footprint parameter rows are counted");
  assert.ok(!Object.hasOwn(read.library.find(d => d.id === part.def).parameters, "Courtyard Clearance"), "and not taken for the component's own");
}
// A track's union word (u32 at 36) puts it in its union: two free tracks in union 3 share a unionId apart from union 8's, and
// no object changes its id. A footprint track's and a footprint arc's (u32 at 48) unions are counted in the notes. The u16 at
// 45 of an arc is a polygon outline's sub-polygon index, not a union. (Every arc of this board belongs to a footprint.)
{
  const name = "PiDP11IOExpander.PcbDoc", plain = WafflePCB.read(name, WaffleAltiumIO.streams(pidp.files[0].bytes)).documents[0];
  const free = key => plain.items.filter(i => i.sourceRecord?.startsWith(key + "#")).map(i => +i.sourceRecord.split("#")[1]);
  const all = key => { const d = WaffleAltiumIO.streams(pidp.files[0].bytes).get(key), v = new DataView(d.buffer, d.byteOffset, d.byteLength), out = [];
    for (let pos = 0; pos < d.length; pos += 5 + v.getUint32(pos + 1, true)) out.push(pos); return out; };   // [type][u32 length][record]
  const streams = WaffleAltiumIO.streams(pidp.files[0].bytes), word = (key, at, records, value) => {
    const data = new Uint8Array(streams.get(key)), v = new DataView(data.buffer), starts = all(key);
    for (const n of records) v.setUint32(starts[n] + 5 + at, value, true);
    streams.set(key, data);
  };
  const tracks = free("tracks6/data").slice(0, 2), owned = all("tracks6/data").map((_, n) => n).find(n => !free("tracks6/data").includes(n));
  assert.equal(tracks.length, 2); assert.ok(owned != null); assert.equal(free("arcs6/data").length, 0);
  word("tracks6/data", 36, [...tracks, owned], 3); word("arcs6/data", 48, [0], 3); word("arcs6/data", 45, [1], 5);
  const doc = WafflePCB.read(name, streams).documents[0], by = new Map();
  for (const i of doc.items) if (i.unionId) by.set(i.unionId, [...(by.get(i.unionId) || []), i.sourceRecord]);
  assert.equal(by.size, 2, "union 3 and union 8");
  assert.deepEqual([...by.values()].find(r => r.some(x => /^tracks6/.test(x))).sort(),
    tracks.map(n => "tracks6/data#" + n).sort());
  assert.ok(doc.notes.includes("Objects in Altium unions inside components, which Waffle does not keep as unions (2)."), "the footprint track and arc, not the second arc");
  assert.deepEqual(doc.items.map(i => i.id), plain.items.map(i => i.id), "a union changes no id");
}
// Mechanical 17-32 keep their source layer name (MECHANICAL23), as earlier imports did: Waffle's Mechanical 17-19 are other
// formats' adhesive, margin and glue layers. The note names each such layer, its Altium name and its objects.
{
  const source = ["RECORD=Board|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER_V8_0NAME=Rear Fab|LAYER_V8_0LAYERID=16908311|LAYER_V8_0MECHENABLED=TRUE",
    "RECORD=Component|ID=0|LAYER=TOP|PATTERN=Box|SOURCEDESIGNATOR=U1|X=10mm|Y=10mm|ROTATION=0",
    "RECORD=Polygon|LAYER=TOP|POLYGONTYPE=Polygon|REMOVENECKS=TRUE|NECKWIDTHTHRESHOLD=5mil|NECKWIDTHFROMRULE=TRUE|KIND0=0|VX0=1mm|VY0=2mm|KIND1=0|VX1=5mm|VY1=2mm|KIND2=0|VX2=5mm|VY2=5mm",
    "RECORD=Track|LAYER=MECHANICAL23|X1=1mm|Y1=1mm|X2=5mm|Y2=1mm|WIDTH=0.2mm",
    "RECORD=ComponentBody|COMPONENT=0|LAYER=MECHANICAL23|V7_LAYER=MECHANICAL23|BODYPROJECTION=0|IDENTIFIER=Box|MODELID=box|MODEL.MODELTYPE=0|MODEL.EXTRUDED.MINZ=0mm|MODEL.EXTRUDED.MAXZ=2mm" +
      "|VX0=8mm|VY0=8mm|VX1=12mm|VY1=8mm|VX2=12mm|VY2=12mm|VX3=8mm|VY3=12mm"].join("\r\n");
  const doc = WaffleAltiumIO.read("m.PcbDoc", new TextEncoder().encode(source)).documents[0];
  const bodies = doc.items.flatMap(i => i.bodies3d || []);
  assert.deepEqual(bodies.map(b => b.layer), ["MECHANICAL23"]);
  assert.deepEqual(doc.items.filter(i => i.kind !== "part").map(i => i.layer), ["Top", "MECHANICAL23"]);
  assert.ok(doc.notes.includes("Pours that take their neck width from a design rule in Altium, kept as a fixed width (1)."), "a text board's pours have the notes of a binary one's");
  assert.ok(!doc.layerNames?.["Mechanical 23"] && !doc.layerNames?.MECHANICAL23);
  assert.ok(doc.notes.includes("Objects on Altium mechanical layers above 16 keep their source layer name: MECHANICAL23 \"Rear Fab\" (2). " +
    "Waffle's Mechanical 17 to 19 are other formats' adhesive, margin and glue layers."), doc.notes.join("\n"));
}
// In a binary file such an object has layer byte 72 (Mechanical 16) and its own layer in its V7 layer ID. An import made
// before that ID was read has it on Mechanical 16 and no sourceLayerVersion, and is read again the same way.
{
  const R = WaffleAltiumRecords, text = Buffer.from("|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER_V8_0NAME=Rear Fab|LAYER_V8_0LAYERID=16908311\0"), size = Buffer.alloc(4);
  size.writeUInt32LE(text.length);
  const byte = n => R.pcbLayerToByte("Mechanical " + n), all = f => R.concatBytes([16, 17, 23, 32, 46, 32767].map(n => {
    const rec = f(byte(Math.min(n, 32)), n);
    // Above 32 there is no layer byte: the record has Mechanical 16's, and the ID says which.
    if (n > 32) { const dv = new DataView(rec.buffer, rec.byteOffset), v7 = R.v7LayerId(byte(32)); for (let i = 5; i + 4 <= rec.length; i++) if (dv.getUint32(i, true) === v7) dv.setUint32(i, 0x01020000 + n, true); }
    return rec;
  }));
  const streams = new Map([["board6/data", Buffer.concat([size, text])], ["tracks6/data", all((l, n) => R.trackRecord([1, -n / 2], [3, -n / 2], l, .1))],
    ["arcs6/data", all((l, n) => R.arcRecord([5, -n / 2], 1, 0, 90, l, .1))], ["fills6/data", all((l, n) => R.fillRecord(7, -n / 2, 8, -n / 2 - .3, 0, l))],
    ["texts6/data", all((l, n) => R.textRecord({text: "T" + n, x: 10, y: -n / 2, size: 1, width: .1}, l, 0, null))]]);
  const read = o => WafflePCB.read("m.PcbDoc", streams, null, o).documents[0], layers = d => d.items.map(i => i.layer), doc = read();
  assert.deepEqual(layers(doc), Array(4).fill(["Mechanical 16", "MECHANICAL17", "MECHANICAL23", "MECHANICAL32", "MECHANICAL46", "MECHANICAL32767"]).flat());
  assert.equal(doc.sourceLayerVersion, 1);
  assert.ok(doc.notes.some(n => n.includes("MECHANICAL17 (4), MECHANICAL23 \"Rear Fab\" (4), MECHANICAL32 (4), MECHANICAL46 (4), MECHANICAL32767 (4)")), doc.notes.join("\n"));
  const older = read({highLayers: false});
  assert.deepEqual([layers(older), older.sourceLayerVersion], [Array(24).fill("Mechanical 16"), undefined]);
  assert.ok(!doc.notes.some(n => /unknown/i.test(n)), doc.notes.join("\n"));
  assert.deepEqual(["MECHANICAL16", "MECHANICAL017", "MECHANICAL32768", "MECHANICAL64532"].map(R.highMechanical), Array(4).fill(R.highMechanical("Top")), "neither a layer with its own name nor a coverlay's ID");
  streams.set("tracks6/data", R.trackRecord([1, -1], [3, -1], byte(16), .1)); for (const k of ["arcs6", "fills6", "texts6"]) streams.delete(k + "/data");
  assert.equal(read().sourceLayerVersion, undefined, "a board without such an object is stored as before");
}
// The census on PiDP-11 with its 3D bodies moved to MECHANICAL26 (same-length edit of the body records): the bodies' layer is
// reported by that note, and lost without it.
{
  const bytes = new Uint8Array(Buffer.from(Buffer.from(pidp.files[0].bytes).toString("latin1").replaceAll("V7_LAYER=MECHANICAL6|NAME= |", "V7_LAYER=MECHANICAL26|NAME=|"), "latin1"));
  const files = [{name:pidp.files[0].name, bytes}], high = {files, entries:C.census(files), imported:WaffleTranslators.import(files, {name:"high", source_rules:"use"})};
  const rows = census(high), bad = rows.filter(r => !r.pass);
  assert.deepEqual(bad.map(r => r.id), [], "every row is accounted for: " + bad.map(r => r.id + " " + (r.detail || [])[0]).join("; "));
  assert.equal(rowOf(rows, "ComponentBodies6.V7_LAYER").metric.reported, 23);
  rejects(high, "ComponentBodies6.V7_LAYER", (e, i) => dropNote(i, /above 16 keep their source layer name/));
}
// ---------------------------------------------------------------- 4. libraries
// A binary library with what the vendored ones, which are text, do not have: layers with names, mask openings of single
// objects, an authored contour, a pad stack, locks, unions and 3D bodies.
function binaryLibrary() {
  const R = WaffleAltiumRecords, mm = v => (v / .0254).toFixed(4) + "mil", byte = R.pcbLayerToByte, text = o => R.textBlock(Object.entries(o).map(([k, v]) => "|" + k + "=" + v).join(""));
  const contour = (type, layer, ring, props, head) => R.contourRecord(type, byte(layer), [ring], null, Object.entries(props).map(([k, v]) => k + "=" + v).join("|"), false, head);
  // Mechanical 23 has no byte of its own: the record has Mechanical 16's, and its V7 layer ID says which.
  const high = R.trackRecord([-3, 3], [3, 3], byte("Mechanical 16"), .1);
  new DataView(high.buffer, high.byteOffset).setUint32(5 + 41, 0x1020000 + 23, true);
  const box = [[-3, -3], [3, -3], [3, 3], [-3, 3]];
  // A half disc: three lines and the arc on its right, which the stored outline draws as chords.
  const arc = Array.from({length: 17}, (_, i) => [1 + Math.cos((i / 16 - .5) * Math.PI), Math.sin((i / 16 - .5) * Math.PI)]);
  const edges = {KIND0: 0, VX0: mm(0), VY0: mm(-1), KIND1: 1, VX1: mm(1), VY1: mm(-1), CX1: mm(1), CY1: mm(0), SA1: 270, EA1: 90, R1: mm(1), KIND2: 0, VX2: mm(1), VY2: mm(1), KIND3: 0, VX3: mm(0), VY3: mm(1)};
  const primitives = [
    R.padRecord({number: "1", x: -2, y: 0, angle: 0, drill: .5, plated: true, tent: {top: true}}, {top: {w: 1, h: 1, shape: "round"}, mid: {w: .8, h: .9, shape: "rect"}, bottom: {w: 1.2, h: 1.1, shape: "octagon"}, tmb: true}, 74),
    R.padRecord({number: "2", x: 2, y: 0, angle: 0, drill: 0, maskExpansion: .07, pasteExpansion: -.03, tent: {bottom: true}}, {top: {w: 1, h: 1, shape: "rect"}}, byte("Top")),
    R.trackRecord([-1, 2], [1, 2], byte("Top"), .2, {locked: true}), high,
    R.trackRecord([-3, -3], [3, -3], byte("Mechanical 15"), .1),
    contour(11, "Top", [[0, -1], ...arc, [0, 1]], {V7_LAYER: "TOP", NAME: " ", KIND: 0, SUBPOLYINDEX: -1, UNIONINDEX: 0, ARCRESOLUTION: "0.5mil", ISSHAPEBASED: "TRUE", CAVITYHEIGHT: "0mil", MAINCONTOURVERTEXCOUNT: 4, ...edges}),
    contour(11, "Top", [[4, 4], [5, 4], [5, 5], [4, 5]], {V7_LAYER: "TOP", NAME: " ", KIND: 0, SUBPOLYINDEX: -1, UNIONINDEX: 0, ARCRESOLUTION: "0.5mil", ISSHAPEBASED: "FALSE", CAVITYHEIGHT: "0mil", KEEPOUTRESTRICTIONS: 1}, {keepout: true}),
    contour(12, "Mechanical 15", box, {V7_LAYER: "MECHANICAL15", NAME: " ", KIND: 0, SUBPOLYINDEX: -1, UNIONINDEX: 0, ARCRESOLUTION: "0.5mil", ISSHAPEBASED: "FALSE", STANDOFFHEIGHT: "0mil", OVERALLHEIGHT: "40mil", BODYPROJECTION: 0,
      BODYCOLOR3D: 255, BODYOPACITY3D: 1, IDENTIFIER: "66,111,120", MODELID: "{11111111-1111-4111-8111-111111111111}", "MODEL.MODELTYPE": 0, "MODEL.2D.X": "0mil", "MODEL.2D.Y": "0mil", "MODEL.2D.ROTATION": 0, "MODEL.3D.ROTX": 0, "MODEL.3D.ROTY": 0, "MODEL.3D.ROTZ": 0,
      "MODEL.3D.DZ": "0mil", "MODEL.EXTRUDED.MINZ": "0mil", "MODEL.EXTRUDED.MAXZ": "40mil", "MODEL.SNAPCOUNT": 1, "MODEL.S0X": "1mil", "MODEL.S0Y": "2mil", "MODEL.S0Z": "3mil", BODYOVERRIDECOLOR: "TRUE"}, {locked: true}),
    R.arcRecord([0, 3], .5, 0, 180, byte("Top"), .2), R.fillRecord(-1, -2, 1, -2.5, 0, byte("Top")), R.trackRecord([-1, 4], [1, 4], byte("Top"), .2), R.trackRecord([-1, 5], [1, 5], byte("Top paste"), .2)];
  const name = "BIN", layer = n => "LAYER" + (56 + n), settings = {KIND: "Protel_Advanced_PCB_Library", VERSION: "3.00", [layer(15) + "NAME"]: "Assembly top", [layer(15) + "MECHENABLED"]: "TRUE", [layer(15) + "MECHKIND"]: "AssemblyTop",
    [layer(14) + "NAME"]: "Nothing here", [layer(14) + "MECHENABLED"]: "TRUE", LAYER_V8_0NAME: "Glue", LAYER_V8_0LAYERID: 0x1020000 + 23, LAYER_V8_0MECHENABLED: "TRUE"};
  const masks = [{PRIMITIVEINDEX: 2, PRIMITIVEOBJECTID: "Track", TYPE: "Mask", SOLDERMASKEXPANSIONMODE: "Manual", SOLDERMASKEXPANSION_MANUAL: "4mil", PASTEMASKEXPANSIONMODE: "None"},
    ...[[5, "Region"], [8, "Arc"], [9, "Fill"], [10, "Track"], [11, "Track"]].map(([index, kind]) => ({PRIMITIVEINDEX: index, PRIMITIVEOBJECTID: kind, TYPE: "Mask", SOLDERMASKEXPANSIONMODE: "None", PASTEMASKEXPANSIONMODE: "Manual", PASTEMASKEXPANSION_MANUAL: "-2mil"}))];
  const cfb = CFB.utils.cfb_new(), put = (at, bytes) => CFB.utils.cfb_add(cfb, "/" + at, bytes);
  put("FileHeader", R.textBlock("PCB 6.0 Binary Library File"));
  put("Library/Header", R.u32Bytes(1));
  put("Library/Data", R.concatBytes([text(settings), R.u32Bytes(1), R.shortStringBlock(name)]));
  put(name + "/Header", R.u32Bytes(primitives.length));
  put(name + "/Parameters", text({PATTERN: name, HEIGHT: "40mil", DESCRIPTION: "Made for the census", COMPONENTKIND: 5, SMARTUNIONSSTORAGE: "1", ITEMGUID: "", REVISIONGUID: ""}));
  put(name + "/WideStrings", R.textBlock("|"));
  put(name + "/Data", R.concatBytes([R.shortStringBlock(name), ...primitives]));
  put(name + "/ExtendedPrimitiveInformation/Header", R.u32Bytes(masks.length));
  put(name + "/ExtendedPrimitiveInformation/Data", R.concatBytes(masks.map(text)));
  put(name + "/SharedUnion", R.textBlock("|ID=1"));
  const files = [{name: "Binary.PcbLib", bytes: new Uint8Array(CFB.write(cfb, {type: "array"}))}];
  return {files, entries: C.census(files).filter(e => !e.id.endsWith("Sh33tJ5")) /* the mark of the file writer */, imported: WaffleTranslators.import(files, {name: "binary library", source_rules: "use"})};
}
{
  const lib = load("altium-lib-census"), binary = binaryLibrary();
  for (const [name, board] of Object.entries({lib, pair: load("altium-lib-pair"), footprints: load("altium-lib-footprints"), binary})) {
    const bad = census(board).filter(r => !r.pass);
    assert.deepEqual(bad.map(r => r.id + " " + (r.detail || [])[0]), [], name + ": every row is accounted for");
  }
  const own = (i, name) => i.model.library.map(d => d.footprint).find(f => f?.name === name), pad = (i, name, n) => own(i, name).pads.find(p => p.number === n);
  const shape = (i, test) => own(i, "BIN").shapes.find(test), def = i => i.model.library.find(d => d.footprint?.name === "BIN");
  for (const [board, id, edit] of [
    [lib, "Footprint.PATTERN", i => { own(i, "PADS").name = "PAD"; }],
    [lib, "Footprint.DESCRIPTION", i => { own(i, "DRAWN").description = "Pins that the footprint numbers otherwise"; }],
    [lib, "Footprint.HEIGHT", i => { delete own(i, "PADS").height; }],
    [lib, "Pads6", i => { pad(i, "PADS", "1").x += .1; }],
    [lib, "Pads6.HOLESHAPE", i => { delete pad(i, "PADS", "4").slotLength; }],
    [lib, "Vias6.DIAMETER", i => { for (const p of own(i, "PADS").pads) if (!p.number) p.w = p.h = p.diameter = 1; }],
    [lib, "Texts6.WIDTH", i => { own(i, "DRAWN").shapes.find(s => s.kind === "text").width = .3; }],
    [binary, "Footprint.COMPONENTKIND", i => { delete def(i).componentKind; }],
    [binary, "Footprint.SMARTUNIONSSTORAGE", i => dropNote(i, /Smart unions of library footprints/)],
    [binary, "SharedUnion", i => { for (const k of i.report.kinds) k.references = (k.references || []).filter(r => r.source.object !== "bin/sharedunion"); }],
    [binary, "Pads6.TENTINGTOP", i => { delete pad(i, "BIN", "1").tent; }],
    [binary, "Pads6.TENTINGBOTTOM", i => { delete pad(i, "BIN", "2").tent; }],
    [binary, "Pads6.SOLDERMASKEXPANSION_MANUAL", i => { delete pad(i, "BIN", "2").maskExpansion; }],
    [binary, "Pads6.PASTEMASKEXPANSION_MANUAL", i => { pad(i, "BIN", "2").pasteExpansion = 0; }],
    [binary, "Pads6.MIDXSIZE", i => { pad(i, "BIN", "1").padStack.Mid.w = 1; }],
    [binary, "Pads6.MIDYSIZE", i => { pad(i, "BIN", "1").padStack.Mid.h = 1; }],
    [binary, "Pads6.BOTXSIZE", i => { pad(i, "BIN", "1").padStack.Bottom.w = 1; }],
    [binary, "Pads6.BOTYSIZE", i => { pad(i, "BIN", "1").padStack.Bottom.h = 1; }],
    [binary, "Pads6.MIDSHAPE", i => { pad(i, "BIN", "1").padStack.Mid.shape = "round"; }],
    [binary, "Pads6.BOTSHAPE", i => { pad(i, "BIN", "1").padStack.Bottom.shape = "rect"; }],
    [binary, "Tracks6.V7_LAYER", i => { shape(i, s => s.layer === "MECHANICAL23").layer = "Mechanical 16"; }],
    [binary, "Tracks6.V7_LAYER", i => dropNote(i, /above 16 keep their source layer name/)],
    [binary, "Tracks6.LOCKED", i => dropNote(i, /Locks on primitives inside components not kept/)],
    [binary, "Library/Layer.NAME", i => dropNote(i, /Names of the library's mechanical layers/)],
    [binary, "Library/Layer.MECHKIND", i => dropNote(i, /Mechanical layer kinds are not kept/)],
    [binary, "ExtendedPrimitiveInformation.SOLDERMASKEXPANSION_MANUAL", i => { delete shape(i, s => s.maskExpansion).maskExpansion; }],
    ...[s => s.arc, s => s.regionShape && s.pasteExpansion, s => s.fill && !s.regionShape && s.pasteExpansion, s => !s.arc && !s.fill && s.pasteExpansion].flatMap(test => [[binary, "ExtendedPrimitiveInformation.PASTEMASKEXPANSION_MANUAL", i => { shape(i, test).pasteExpansion = 0; }],
      [binary, "ExtendedPrimitiveInformation.PASTEMASKEXPANSIONMODE", i => { delete shape(i, test).pasteExpansion; }]]),
    [binary, "Regions6.MAINCONTOURVERTEXCOUNT", i => { shape(i, s => s.regionShape).regionShape.contour.pop(); }],
    [binary, "Regions6.R<n>", i => { const c = shape(i, s => s.regionShape).regionShape.contour; c.splice(c.findIndex(g => g.kind === "arc"), 1, {kind: "line", a: [1, 1], b: [1, -1]}); }],
    [binary, "Regions6.SA<n>", i => { const arc = shape(i, s => s.regionShape).regionShape.contour.find(g => g.kind === "arc"); [arc.start, arc.end] = [arc.end, arc.start]; }],
    [binary, "Regions6.EA<n>", i => { const arc = shape(i, s => s.regionShape).regionShape.contour.find(g => g.kind === "arc"); arc.ccw = !arc.ccw; }],
    [binary, "Regions6.VX<n>", i => { for (const g of shape(i, s => s.regionShape).regionShape.contour) if (g.a) g.a[0] += .1; }],
    [binary, "Regions6.KEEPOUTRESTRICTIONS", i => { for (const s of own(i, "BIN").shapes) if (s.keepoutRestrictions) s.keepoutRestrictions = 31; }],
    [binary, "ComponentBodies6.LOCKED", i => dropNote(i, /Locks on 3D bodies in the library/)],
    [binary, "ComponentBodies6.MODEL.SNAPCOUNT", i => dropNote(i, /Snap points of 3D bodies/)],
    [binary, "ComponentBodies6.MODEL.S<n>X", i => dropNote(i, /Snap points of 3D bodies/)],
    [binary, "ComponentBodies6.BODYOVERRIDECOLOR", i => dropNote(i, /colour replaces the colours of their model/)],
  ]) rejects(board, id, (e, i) => edit(i));
  // Written again, the footprint's region keeps its arc.
  const again = WaffleTranslators.import(WaffleTranslators.export("altium", binary.imported.model, {scope: "libraries", name: "Again"}).files, {name: "again", source_rules: "use"});
  const edgesOf = i => shape(i, s => s.regionShape?.contour.some(g => g.kind === "arc")).regionShape.contour;
  assert.deepEqual(edgesOf(again), edgesOf(binary.imported));
  // An object on a paste layer is the opening itself, and a library says once that it has unions.
  assert.ok(!binary.imported.model.importNotes.some(n => /openings of single objects/.test(n)));
  assert.equal(shape(binary.imported, s => s.layer === "Top paste").pasteExpansion, undefined);
  assert.equal(binary.imported.model.importNotes.filter(n => /Unions of footprint primitives.*\(1\)/.test(n)).length, 1);
}
console.log("PASS Altium census rules: " + Object.values(ROWS).flat().length + " rows accounted for on the vendored boards; each new comparison rejects a changed value");
