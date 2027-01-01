"use strict";
// KiCad 6–10 import (app/packages/import-export-kicad/import-kicad.js, app/shared/parsers/sexpr.js).
// 1. Round trip: the built-in example project -> kicad-export.js / kicad-schematic.js ->
//    import -> compare pad, track, via, outline and pin-net geometry with the original.
// 2. Hand-written KiCad 8 fixtures in tests/fixtures/import (synthetic, written for this
//    test, MIT like the rest of the repository): zones, arc tracks, blind vias, stackup,
//    arc board edge with a cutout, bottom footprints, power symbols, multi-unit and
//    mirrored symbols, hierarchical sheets, global labels and project net classes.
// 3. A KiCad 6 sheet whose references live in symbol_instances.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup", "kicad-export", "kicad-schematic", "import-link", "pcb-pours", "polygon-pour", "sexpr", "import-formats", "import-kicad", "net-intent", "signals", "rules", "edit-selection", "sch-place"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, K = WaffleKiCad, I = WaffleImportFormats, enc = new TextEncoder();
const fixture = n => fs.readFileSync(path.join(__dirname, "../fixtures/import", n), "utf8");
const file = (name, text) => ({name, bytes: enc.encode(text)});
{
  const source = '(kicad_pcb (version 20240108) (footprint "Board:Logo" (layer "F.Cu") (at 1 2) (uuid "ab12-3456")) (module "Old" (layer F.Cu) (at 2 3) (tstamp DEADBEEF)))';
  const ids = () => I.readSet([file("ids.kicad_pcb", source)])[0].documents[0].items.filter(i => i.kind === "part").map(i => [i.kicadSourceId, i.link]);
  assert.deepEqual(ids(), [["ab12-3456", "kicad-footprint-ab12-3456"], ["deadbeef", "kicad-footprint-deadbeef"]]);
  assert.deepEqual(ids(), ids(), "board-only decoration links survive a fresh import");
}
// Missing and non-numeric axes must not manufacture copper at the origin.
{
  const board = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal))
    (footprint "R" (layer "F.Cu") (at nope 12) (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS")))
    (footprint "R" (layer "F.Cu") (at 0 12) (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS")))
    (gr_line (start nope 5) (end 10 5) (layer "F.Cu") (stroke (width 0.2) (type solid)))
    (segment (start 1 2) (end 3 nope) (width 0.2) (layer "F.Cu"))
    (segment (start 2 3) (end 3) (width 0.2) (layer "F.Cu"))
    (segment (start 0 1) (end 10 0) (width 0.2) (layer "F.Cu")))`;
  const [result] = I.readSet([file("bad-points.kicad_pcb", board)]);
  const items = result.documents[0].items;
  assert.deepEqual(items.filter(i => i.kind === "part").map(i => [i.ref, i.x, i.y]), [["R2", 0, 12]]);
  assert.deepEqual(items.filter(i => i.kind === "track").map(i => i.points), [[[0, 1], [10, 0]]]);
  assert.ok(result.notes.some(note => /malformed required values/.test(note)));
}
// Footprint text that names the footprint's fields stays as written and shows the part's values
// (Waffle.partText), so an edit to a field shows at once.
{
  const board = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (37 "F.SilkS" user))
    (footprint "C" (layer "F.Cu") (at 5 5)
      (property "Reference" "C1" (at 0 -2 0) (layer "F.SilkS")) (property "Value" "22u" (at 0 2 0) (layer "F.Fab"))
      (property "Voltage Rating" "25V" (at 0 3 0) (layer "F.Fab") (hide yes))
      (fp_text user "\${Voltage Rating}" (at 0 4 0) (layer "F.SilkS"))
      (fp_text user "\${REFERENCE} \${VALUE}/\${VOLTAGE RATING}" (at 0 5 0) (layer "F.SilkS"))
      (fp_text user "\${LAYER}" (at 0 6 0) (layer "F.SilkS"))
      (fp_text user "Rev \${REFERENCE} on \${LAYER}" (at 0 7 0) (layer "F.SilkS"))))`;
  const [result] = I.readSet([file("fields.kicad_pcb", board)]);
  const part = result.documents[0].items.find(i => i.kind === "part"), def = result.library.find(d => d.id === part.def);
  const texts = def.footprint.shapes.filter(s => s.kind === "text");
  assert.deepEqual(texts.map(s => s.text), ["${Voltage Rating}", "${REFERENCE} ${VALUE}/${VOLTAGE RATING}", "F.SilkS", "Rev ${REFERENCE} on F.SilkS"], "a layer shows its name");
  assert.deepEqual(texts.map(s => A.special(s, part, def).text), ["25V", "C1 22u/25V", "F.SilkS", "Rev C1 on F.SilkS"]);
  assert.equal(A.special(texts[1], {...part, ref: "C9", parameters: {...part.parameters, "Voltage Rating": "50V"}}, def).text, "C9 22u/50V");
}
// Two placements of the same KiCad unit are distinct physical components.
{
  const sch = `(kicad_sch (version 20231120) (uuid "aaaaaaaa-aaaa-4000-8000-000000000001")
    (lib_symbols (symbol "Device:R" (property "Reference" "R" (at 0 0 0))
      (symbol "R_0_1" (rectangle (start -1 -2) (end 1 2)))
      (symbol "R_1_1" (pin passive line (at 0 2 270) (length 1) (name "~") (number "1")))))
    (symbol (lib_id "Device:R") (at 10 10 0) (unit 1) (uuid "aaaaaaaa-aaaa-4000-8000-000000000011")
      (property "Reference" "R1" (at 12 10 0)) (property "Value" "1k" (at 12 12 0)))
    (symbol (lib_id "Device:R") (at 40 10 0) (unit 1) (uuid "aaaaaaaa-aaaa-4000-8000-000000000021")
      (property "Reference" "R1" (at 42 10 0)) (property "Value" "2k" (at 42 12 0))))`;
  const pcb = `(kicad_pcb (version 20240108)
    (footprint "R" (layer "F.Cu") (at 15 9) (path "/aaaaaaaa-aaaa-4000-8000-000000000001/aaaaaaaa-aaaa-4000-8000-000000000021")
      (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))))`;
  const results = I.readSet([file("duplicate-ref.kicad_sch", sch), file("duplicate-ref.kicad_pcb", pcb)]);
  const [a, b] = results[0].documents[0].items.filter(item => item.kind === "part");
  const placed = results[1].documents[0].items.find(item => item.kind === "part");
  assert.equal(a.ref, b.ref);
  assert.equal(a.link, "kicad-aaaaaaaa-aaaa-4000-8000-000000000011");
  assert.equal(b.link, placed.link);
}
{
  require("../../app/packages/import-export-kicad/library-import-kicad.js");
  const symbol=`(symbol "Test:Device"
    (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (symbol "Device_1_1"
      (pin unspecified line (at -2.54 0 0) (length 2.54) (name "IO") (number "1"))
      (pin power_in line (at 0 2.54 270) (length 2.54) (name "VCC") (number "2"))
      (pin future_type line (at 2.54 0 180) (length 2.54) (name "X") (number "3"))))`;
  const library=WaffleLibraryImportKiCad.pair([{name:"device.kicad_sym",text:`(kicad_symbol_lib (version 20231120) ${symbol})`}]).library;
  const [sheet]=I.readSet([file("typed.kicad_sch",`(kicad_sch (version 20231120)
    (lib_symbols ${symbol})
    (symbol (lib_id "Test:Device") (at 10 10 0) (unit 1) (uuid "aaaaaaaa-aaaa-4000-8000-000000000011")
      (property "Reference" "U1" (at 12 10 0)) (property "Value" "Device" (at 12 12 0))))`)]);
  for(const definition of [library[0],sheet.library[0]]){
    const types=new Map(definition.symbol.pins.map(pin=>[pin.number,pin.electrical]));
    assert.equal(types.get("1"),4,"unspecified pins are passive");
    assert.equal(types.get("2"),7,"power pins keep their electrical type");
    assert.equal(types.get("3"),4,"unknown pin types are passive, not power");
  }
}
// A flex build keeps the material names of its stackup, and a layer type Waffle does not read is named.
{
  const board = `(kicad_pcb (version 20221018) (generator test) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup (stackup
    (layer "F.Paste" (type "Top Solder Paste"))
    (layer "coverlay 1" (type "coverlay") (thickness 0.05) (material "Kapton"))
    (layer "F.Mask" (type "Top Solder Mask") (thickness 0.025) (material "Polyimide") (epsilon_r 3.4))
    (layer "F.Cu" (type "copper") (thickness 0.018))
    (layer "dielectric 1" (type "core") (thickness 0.05) (material "Polyimide") (epsilon_r 3.3) (loss_tangent 0.004))
    (layer "B.Cu" (type "copper") (thickness 0.018)))) (net 0 ""))`;
  const [{documents: [doc]}] = I.readSet([file("flex.kicad_pcb", board)]);
  assert.deepEqual(doc.stackup.layers.map(l => [l.type, l.material, l.thickness, l.dk]), [["Solder Mask", "Polyimide", .025, 3.4], ["Signal", "Copper", .018, undefined], ["Dielectric", "Polyimide", .05, 3.3], ["Signal", "Copper", .018, undefined]]);
  assert.equal(doc.stackup.main, undefined, "materials alone do not make the board flex");
  assert.deepEqual(doc.notes.filter(n => /Stackup layer/.test(n)), ["Stackup layer coverlay 1 (type coverlay, material Kapton) was not imported."]);
}
// Coverlay written as a mask layer, a dielectric of two sheets, and a flex material named only by its colour
// arrive as such. The board is not marked flex: the notes say how.
{
  const stackup = `(stackup
    (layer "F.Mask" (type "Top Solder Mask") (thickness 0.0275) (material "Polyimide Coverlay"))
    (layer "F.Cu" (type "copper") (thickness 0.018))
    (layer "dielectric 1" (type "core") (thickness 0.025) (material "PP-006") (color "Polyimide") addsublayer (thickness 0.2) (material "FR4") (epsilon_r 4.5))
    (layer "B.Cu" (type "copper") (thickness 0.018)))`;
  const read = setup => I.readSet([file("flex.kicad_pcb", `(kicad_pcb (version 20221018) (generator test) (general (thickness 0.2)) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)
    (40 "Dwgs.User" user "User.Drawings") (44 "Edge.Cuts" user) (50 "User.1" user "F.Stiffener") (51 "User.2" user "Notes") (52 "User.3" user "Unused")) (setup ${setup}) (net 0 "")
    (gr_line (start 0 0) (end 5 0) (layer "User.1") (width 0.1)) (gr_line (start 0 1) (end 5 1) (layer "User.2") (width 0.1))
    (gr_text "Fold line" (at 2 3) (layer "Dwgs.User") (effects (font (size 1 1)))))`)], {fidelity: {add() {}, track() {}, produced() {}, note() {}}})[0].documents[0];
  const doc = read(stackup), flexNote = d => d.notes.filter(n => /turn on Flex/.test(n));
  assert.deepEqual(doc.stackup.layers.map(l => [l.type, l.material, l.thickness, l.color]), [["Coverlay", "Polyimide Coverlay", .0275, undefined], ["Signal", "Copper", .018, undefined],
    ["Dielectric", "PP-006", .025, "Polyimide"], ["Dielectric", "FR4", .2, undefined], ["Signal", "Copper", .018, undefined]]);
  assert.equal(WaffleStackup.thickness(doc), .2885);
  assert.equal(doc.stackup.main, undefined, "materials alone do not make the board flex");
  assert.match(flexNote(doc).join(), /flex materials \(Top Coverlay, dielectric 1\)/);
  // Without a stackup the board thickness still counts.
  const plain = read("");
  assert.ok(Math.abs(WaffleStackup.thickness(plain, new Map()) - .2) < .002, "a 0.2 mm board is 0.2 mm thick");
  assert.ok(plain.notes.some(n => /board thickness \(0\.2 mm\) but no layer stack/.test(n)));
  assert.deepEqual(flexNote(plain), [], "a thin board alone is no evidence");
  // Drawings of stiffeners and folds stay drawings on layers that are plotted, under the designer's names.
  const [stiffener, notes] = doc.items.filter(i => i.kind === "graphic").map(i => i.layer);
  assert.deepEqual([stiffener, notes], ["Mechanical 32", "Mechanical 2"]);
  assert.deepEqual(doc.layerNames, {"Mechanical 32": "F.Stiffener", "Mechanical 2": "Notes"});
  assert.match(doc.notes.find(n => /stay drawings/.test(n)), /layer "F\.Stiffener" \(Mechanical 32\), text on Mechanical\. .*Add stiffener and Add bend line/);
}
// Sheet arcs and Béziers, and board and footprint arcs, keep their exact curve beside the sampled
// points, and the import report counts them as kept, not approximated.
{
  const rows = [], fidelity = {add: (kind, status, source, reason) => rows.push({kind, status, reason}), track: (kind, status, source, object, reason) => rows.push({kind, status, reason}), produced() {}, note() {}};
  const sch = `(kicad_sch (version 20231120) (generator eeschema) (uuid "11111111-1111-1111-1111-111111111111") (paper "A4")
  (lib_symbols (symbol "X:CURVY" (property "Reference" "U" (at 0 0 0)) (symbol "CURVY_1_1"
   (arc (start 2.54 0) (mid 0 2.54) (end -2.54 0) (stroke (width 0.254) (type default)) (fill (type none)))
   (bezier (pts (xy 0 0) (xy 1 2) (xy 3 2) (xy 4 0)) (stroke (width 0.254) (type default)) (fill (type none))))))
  (symbol (lib_id "X:CURVY") (at 50 50 0) (unit 1) (uuid "44444444-4444-4444-4444-444444444444") (property "Reference" "U1" (at 50 45 0)))
  (arc (start 10 10) (mid 15 5) (end 20 10) (stroke (width 0.2) (type default)) (fill (type none)) (uuid "22222222-2222-2222-2222-222222222222"))
  (bezier (pts (xy 30 30) (xy 31 28) (xy 33 28) (xy 34 30)) (stroke (width 0.2) (type default)) (fill (type none)) (uuid "33333333-3333-3333-3333-333333333333")))`;
  const pcb = `(kicad_pcb (version 20221018) (generator test) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user)) (net 0 "")
  (footprint "X:ARCY" (layer "F.Cu") (at 20 20) (fp_arc (start -2 0) (mid 0 -2) (end 2 0) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
   (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))
  (gr_arc (start 5 30) (mid 10 25) (end 15 30) (stroke (width 0.15) (type solid)) (layer "F.SilkS")))`;
  const [sheet, board] = I.readSet([file("curves.kicad_sch", sch), file("curves.kicad_pcb", pcb)], {fidelity});
  const g = sheet.documents[0].items.filter(i => i.kind === "graphic");
  assert.ok(A.pathArc(g[0]) && WaffleSchCurves.bezier(g[1]), "the sheet arc and Bézier are exact");
  assert.deepEqual(g[1].points.map(p => p.map(v => +v.toFixed(4))), WaffleSchCurves.bezierPoints([[30, 30], [31, 28], [33, 28], [34, 30]], 16).map(p => p.map(v => +v.toFixed(4))), "the sheet Bézier is sampled in 16 even steps");
  const silk = board.documents[0].items.find(i => i.kind === "graphic"), shape = board.library.find(d => d.footprint).footprint.shapes.find(s => s.kind === "path");
  assert.ok(A.pathArc(silk) && A.pathArc(shape), "the board and footprint arcs are exact");
  assert.deepEqual(rows.filter(r => r.kind === "graphic").map(r => r.status), ["kept", "kept", "kept", "kept", "kept", "kept"], JSON.stringify(rows.filter(r => r.kind === "graphic")));
  console.log("PASS KiCad sheet, board and footprint curves import as exact curves");
}
// A footprint excluded from position files is reported as still placed, unless it is also excluded from
// the BOM: parts the BOM leaves out are not in the pick-and-place file.
{
  const rows = [], fidelity = {add() {}, track: (kind, status, source, object, reason) => rows.push({kind, ref: object?.ref, reason}), produced() {}, note() {}};
  const fp = (ref, attr, x) => `(footprint "X:R" (layer "F.Cu") (at ${x} 5) (property "Reference" "${ref}" (at 0 0 0) (layer "F.SilkS")) (attr ${attr})
   (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))`;
  const pcb = `(kicad_pcb (version 20240108) (generator test) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user)) (net 0 "")
  ${fp("TP1", "smd exclude_from_pos_files exclude_from_bom", 5)} ${fp("TP2", "smd exclude_from_pos_files", 10)})`;
  I.readSet([file("pos.kicad_pcb", pcb)], {fidelity});
  const reason = ref => rows.find(r => r.kind === "part" && r.ref === ref)?.reason || "";
  assert.doesNotMatch(reason("TP1"), /position files/, "excluded from the BOM too: the part is not in the pick-and-place file");
  assert.match(reason("TP2"), /exclusion from position files is not kept: the footprint is in the pick-and-place file/);
  console.log("PASS KiCad position-file exclusion is reported only for parts still placed");
}
// The exact arc an import keeps is the arc a saved project reads back (format-2-values.js), so outputs
// made before the first save match those made after it: a placed semicircle stays 180°, not 180.00000000001°.
{
  for (const f of ["format-2-units", "format-2-values"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const V = WaffleFormat2Values, arcs = [];
  const pcb = `(kicad_pcb (version 20221018) (generator test) (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) (net 0 "")
  (footprint "X:SEMI" (layer "F.Cu") (at 137.33 81.71 90) (fp_arc (start -1.44 -0.08) (mid -1.39 -0.13) (end -1.34 -0.08) (stroke (width 0.1) (type solid)) (layer "F.SilkS")))
  (gr_arc (start 5.1 30.3) (mid 10.07 25.11) (end 15.3 30.7) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
  (arc (start 40.1 10.2) (mid 32.93 7.07) (end 30.3 0.1) (width 0.2) (layer "F.Cu") (net 0)))`;
  const legacy = '(kicad_pcb (version 20171130) (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) (gr_arc (start 1.5 -2) (end 4.5 2.1) (angle 200) (layer F.SilkS) (width 0.1)))';
  const sch = `(kicad_sch (version 20231120) (generator eeschema) (uuid "11111111-1111-1111-1111-111111111111") (paper "A4")
  (lib_symbols (symbol "X:CURVY" (property "Reference" "U" (at 0 0 0)) (symbol "CURVY_1_1" (arc (start 2.54 0.1) (mid 0.07 2.53) (end -2.5 0.3) (stroke (width 0.254) (type default)) (fill (type none))))))
  (symbol (lib_id "X:CURVY") (at 50 50 0) (unit 1) (uuid "44444444-4444-4444-4444-444444444444") (property "Reference" "U1" (at 50 45 0)))
  (arc (start 10.1 10.3) (mid 15.07 5.11) (end 20.3 10.7) (stroke (width 0.2) (type default)) (fill (type none)) (uuid "22222222-2222-2222-2222-222222222222")))`;
  for (const result of I.readSet([file("semi.kicad_pcb", pcb), file("legacy.kicad_pcb", legacy), file("curves.kicad_sch", sch)])) {
    for (const doc of result.documents) arcs.push(...doc.items.filter(i => i.arc));
    for (const def of result.library) arcs.push(...(def.footprint || def.symbol)?.shapes.filter(s => s.arc) || []);
  }
  assert.equal(arcs.length, 6, "three board arcs, a footprint arc, a sheet arc and a symbol arc");
  for (const item of arcs) assert.deepEqual(V.decode(V.encode(item.arc)), item.arc, "a saved " + item.kind + " arc reads back as imported");
  console.log("PASS KiCad arcs import as the saved project holds them");
}

const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-3) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const defsOf = p => new Map(p.library.map(d => [d.id, d]));
// A legacy (KiCad 5) arc is centre, start point and angle. KiCad ends it at the start point turned
// by the negated angle in its Y-down frame, so +90° from (5, 0) about the origin ends at (0, 5):
// the same arc a KiCad 6 file writes with three points.
{
  const arcOf = source => I.readSet([file("arc.kicad_pcb", '(kicad_pcb (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) ' + source + ")")])[0]
    .documents[0].items.find(i => i.kind === "graphic").points;
  const legacy = arcOf('(version 20171130) (gr_arc (start 0 0) (end 5 0) (angle 90) (layer F.SilkS) (width 0.1))');
  const modern = arcOf('(version 20240108) (gr_arc (start 5 0) (mid 3.535534 3.535534) (end 0 5) (layer "F.SilkS") (stroke (width 0.1) (type solid)))');
  for (const points of [legacy, modern]) {
    assert.ok(nearP(points[0], [5, 0]) && nearP(points.at(-1), [0, 5]), "the arc runs from (5, 0) to (0, 5)");
    assert.ok(points.every(p => near(Math.hypot(...p), 5) && p[1] >= -1e-9), "through the positive Y quadrant");
  }
  // The exact arc comes from the file's centre and angle, not from rounded samples: it holds up to 359°.
  const graphicOf = source => I.readSet([file("arc.kicad_pcb", '(kicad_pcb (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) ' + source + ")")])[0]
    .documents[0].items.find(i => i.kind === "graphic");
  for (const angle of [90, -90, 200, 330, 345, 359, -359]) {
    const g = graphicOf("(version 20171130) (gr_arc (start 1.5 -2) (end 4.5 2) (angle " + angle + ") (layer F.SilkS) (width 0.1))");
    assert.ok(A.pathArc(g), "a " + angle + " degree legacy arc is exact");
    assert.deepEqual([g.arc.c, g.arc.r, Math.round(-A.arcSweep(g.arc) * 1e9) / 1e9], [[1.5, -2], 5, angle], "its centre, radius and angle");
  }
}
function projectOf(results) {
  const p = A.project("Imported");
  p.documents = results.flatMap(r => r.documents);
  p.library = results.flatMap(r => r.library);
  WaffleImportLink.reconcile(p, p.documents);  // as the app assembles an import: board rules join the project rule book
  return p;
}
const worldPads = (part, def) => A.pins(part, def, "pcb").map(p => ({n: p.number, at: p.at, w: p.w, h: p.h, drill: p.drill || 0}));

{
  const source = `(kicad_pcb (version 20240108)
    (footprint "Test:Connector" (layer "B.Cu") (at 10 10 30)
      (pad "" thru_hole rect (at 0 0 30) (size 2 .6) (drill oval 2 .6) (layers "*.Cu" "*.Mask"))
      (pad "" np_thru_hole oval (at 3 0 120) (size .8 1.6) (drill oval .8 1.6) (layers "*.Cu" "*.Mask"))
      (pad "2" smd oval (at 6 0 30) (size 2 1) (layers "B.Cu" "B.Mask"))
      (pad "3" thru_hole oval (at 9 0 30) (size 2 1) (drill .6) (layers "*.Cu" "*.Mask"))
      (pad "4" thru_hole circle (at 12 0 30) (size 1 1) (drill oval .6 .6) (layers "*.Cu" "*.Mask"))))`;
  const imported = projectOf(I.readSet([file("Connector.kicad_pcb", source)]));
  A.validate(imported);
  const [board] = imported.documents;
  const [plated, unplated, smd, rounded, equalAxes] = imported.library[0].footprint.pads;
  assert.deepEqual([plated.drill, plated.slotLength, plated.slotAngle || 0, plated.plated, plated.shape], [.6, 2, 0, true, "rect"]);
  assert.deepEqual([unplated.drill, unplated.slotLength, unplated.slotAngle, unplated.plated, unplated.shape], [.8, 1.6, 90, false, "oval"]);
  assert.deepEqual([smd, rounded, equalAxes].map(pad => [pad.drill, pad.slotLength, pad.shape]),
    [[0, undefined, "oval"], [.6, undefined, "oval"], [.6, undefined, "round"]]);
  assert.ok(!board.notes.some(note => /Slotted holes import as round holes/.test(note)));

  require("../../app/packages/pcb-editing/pcb-appearance.js");
  require("../../app/packages/fab-outputs/fab-outputs.js");
  const model = WaffleFabOutputs.analyse(imported, board);
  const [first, second] = model.drills;
  const cos30 = Math.sqrt(3) / 2, sine30 = .5, x = 10 + 3 * cos30, y = 10 - 3 * sine30;
  assert.deepEqual(model.drills.map(hole => [hole.d, hole.plated, !!hole.endpoints]), [[.6, true, true], [.8, false, true], [.6, true, false], [.6, true, false]]);
  for (const [hole, endpoints] of [[first, [[10 - .7 * cos30, 10 + .7 * sine30], [10 + .7 * cos30, 10 - .7 * sine30]]],
    [second, [[x - .4 * cos30, y + .4 * sine30], [x + .4 * cos30, y - .4 * sine30]]]]) {
    assert.ok(hole.endpoints.every((point, index) => nearP(point, endpoints[index], 1e-6)), "fabrication slot follows the KiCad world angle");
  }
  console.log("PASS rotated plated and unplated KiCad drill slots with independent oval copper");
}

{
  const source = `(kicad_pcb (version 20240108) (setup (pad_to_mask_clearance .05) (pad_to_paste_clearance -.025))
    (net 1 "ApertureNet")
    (footprint "Test:Stencil" (layer "F.Cu") (at 10 10)
      (pad "" smd rect (at 1 0) (size .9 .9) (layers "F.Paste"))
      (pad "1" thru_hole circle (at 2 0) (size 1 1) (drill .5) (layers "*.Cu" "F.Mask"))
      (pad "2" smd rect (at 3 0) (size 1 1) (layers "F.Cu" "F.Mask"))
      (pad "3" smd rect (at 4 0) (size 1 1) (layers "F.Cu" "F.Mask" "F.Paste"))
      (pad "4" smd rect (at 5 0) (size .8 .6) (layers "B.Mask") (solder_mask_margin .12) (net 1 "ApertureNet"))))`;
  const settings = JSON.stringify({net_settings: {classes: [{name: "Default", clearance: .21}]}});
  const imported = projectOf(I.readSet([file("Stencil.kicad_pro", settings), file("Stencil.kicad_pcb", source)]));
  const [board] = imported.documents, fab = WaffleFabOutputs, model = fab.analyse(imported, board);
  const openings = layer => model.layers.get(layer).filter(f => f.pad).map(f => [f.at[0], fab.plotPad(f, fab.defaults()).w]);
  assert.equal(WaffleRules.stored(board, imported).defaults.clearance, .21);
  assert.ok(imported.rules.list.some(rule => rule.origin?.key === "clearance-1" && rule.gap === .21));
  assert.ok(imported.rules.list.some(rule => rule.origin?.key === "solderMask-1" && rule.expansion === .05));
  assert.ok(imported.rules.list.some(rule => rule.origin?.key === "pasteMask-1" && rule.expansion === -.025));
  const part = board.items.find(item => item.kind === "part");
  const mask = imported.library[0].footprint.pads.find(pad => pad.layer === "Bottom mask");
  assert.deepEqual([mask.number, mask.net, mask.maskExpansion, part.pinNets["4"]], ["", undefined, undefined, undefined]);
  assert.deepEqual(openings("Top"), [[12, 1], [13, 1], [14, 1]]);
  assert.deepEqual(openings("Top mask"), [[12, 1.1], [13, 1.1], [14, 1.1]]);
  assert.deepEqual(openings("Bottom mask"), [[15, .8]]);
  assert.deepEqual(openings("Top paste"), [[11, .9], [14, .95]]);
  assert.deepEqual(openings("Bottom paste"), []);
  console.log("PASS KiCad board mask and paste rules, exact stencil pads and explicit film exclusions");
}

// The same file can contain standalone and historical annotations as well as the active project.
{
  const root = "a0000000-0000-4000-8000-000000000000", middle = "b0000000-0000-4000-8000-000000000000";
  const child = "e0000000-0000-4000-8000-000000000000", outer = "1234", inner = "5678";
  const path = `/${root}/${outer}/${inner}`;
  const instance = (name, sheetPath, ref) => `(project "${name}" (path "${sheetPath}" (reference "${ref}") (unit 1)))`;
  const children = (uuid, placements) => `(kicad_sch (version 20231120) (generator eeschema) (uuid "${uuid}") (lib_symbols) ` +
    placements.map(([id, name]) => `(sheet (at 0 0) (size 20 15) (uuid "${id}") (property "Sheetname" "${name}") (property "Sheetfile" "${name}.kicad_sch"))`).join(' ') + ')';
  const sources = [file("demo.kicad_pro", "{}"), file("demo.kicad_sch", children(root, [[outer, "middle"]])),
    file("middle.kicad_sch", children(middle, [[inner, "child"]]))];
  const archive = extra => file("child.kicad_sch", fixture("child.kicad_sch").replace(/\(instances \(project[^\n]+/,
    `(instances ${instance("demo", "/" + child, "R?")} ${instance("unrelated", path, "R99")} ${instance("demo", `/${root}/${inner}`, "R98")} ${instance("demo", path, "R23")} ${extra})`));
  const resistor = results => results.flatMap(r => r.documents).find(d => d.sourceName === "child.kicad_sch").items.find(i => i.kind === "part");
  assert.equal(resistor(I.readSet([...sources, archive("")])).ref, "R23", "uses selected project and full nested sheet path");
  assert.equal(resistor(I.readSet([archive("")])).ref, "R?", "a separately opened child keeps its standalone reference");
  assert.equal(resistor(I.readSet([...sources, archive(instance("demo", path, "R24"))])).ref, "R?", "conflicting exact placement records stay unresolved");
  const repeated = file("demo.kicad_sch", children(root, [[outer, "middle"], ["abcd", "middle"]]));
  assert.equal(resistor(I.readSet([sources[0], repeated, sources[2], archive("")])).ref, "R?", "a repeated ancestor cannot supply one global reference");
  const ambiguous = file("middle.kicad_sch", children(middle, [[inner, "child"], [inner, "absent"]]));
  assert.equal(resistor(I.readSet([sources[0], sources[1], ambiguous, archive("")])).ref, "R?", "duplicate sheet placement IDs cannot establish a unique path");
  console.log("PASS project-specific nested KiCad references, standalone, repeated and ambiguous child placements");
}

// A datasheet parameter in any spelling (an Altium or Eagle import keeps "Datasheet" as written)
// fills KiCad's Datasheet field, in the embedded library symbol and on the placed symbol.
{
  const project = WaffleParts.example(), sheet = project.documents.find(d => d.kind === "schematic");
  const part = sheet.items.find(i => i.kind === "part"), def = project.library.find(d => d.id === part.def);
  def.parameters = {...def.parameters, "Data Sheet": "https://example.com/part.pdf"};
  delete def.parameters.DATASHEET;
  const text = WaffleKiCadSchematic.exportSheet(project, sheet).content;
  assert.equal(text.split('(property "Datasheet" "https://example.com/part.pdf"').length - 1, 1 + sheet.items.filter(i => i.def === def.id).length);
}

// ------------------------------------------------------------------ 1. round trip
{
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), sheet = project.documents.find(d => d.kind === "schematic");
  const pcb = K.exportBoard(project, board), sch = WaffleKiCadSchematic.exportSheet(project, sheet);
  const results = I.readSet([file("example.kicad_pcb", pcb.content), file("example.kicad_sch", sch.content)]);
  const imported = projectOf(results);
  A.validate(imported);
  const b2 = imported.documents.find(d => d.kind === "pcb"), s2 = imported.documents.find(d => d.kind === "schematic");
  const d1 = defsOf(project), d2 = defsOf(imported);
  // Footprints: every source part, at the same world pad positions with the same nets.
  let pads = 0;
  for (const part of board.items.filter(i => i.kind === "part")) {
    const other = b2.items.find(i => i.kind === "part" && i.ref === part.ref);
    assert.ok(other, "missing footprint " + part.ref);
    assert.equal(other.layer || "Top", part.layer || "Top");
    const want = worldPads(part, d1.get(part.def)), got = worldPads(other, d2.get(other.def));
    assert.equal(got.length, want.length, part.ref);
    for (const w of want) {
      const g = got.find(x => x.n === w.n && nearP(x.at, w.at));
      assert.ok(g, part.ref + " pad " + w.n + " moved");
      assert.ok(near(g.drill, w.drill), part.ref + " drill");
      const net = part.pinNets?.[w.n] ?? "";
      assert.equal(other.pinNets[w.n] ?? "", net, part.ref + "." + w.n + " net");
      pads++;
    }
  }
  assert.ok(pads >= 12, "pads " + pads);
  // Free pads wrapped in synthetic Waffle:BoardPad (ATR_PAD*) footprints unwrap back to standalone pads.
  assert.equal(b2.items.filter(i => i.kind === "pad").length, board.items.filter(i => i.kind === "pad").length);
  assert.equal(b2.items.filter(i => i.kind === "part" && /^ATR_PAD/.test(i.ref)).length, 0);
  // Tracks: the same set of copper segments, layers, widths and nets.
  const segs = doc => doc.items.filter(i => i.kind === "track").flatMap(t => t.points.slice(1).map((p, k) => {
    const a = t.points[k].map(v => v.toFixed(3)).join(","), b = p.map(v => v.toFixed(3)).join(",");
    return [a < b ? a + "|" + b : b + "|" + a, t.layer, t.width.toFixed(3), t.net || ""].join(" ");
  }).filter(s => !/^(\S+)\|\1 /.test(s))).sort();
  assert.deepEqual(segs(b2), segs(board));
  const vias = doc => doc.items.filter(i => i.kind === "via").map(v => [v.x, v.y, v.diameter, v.drill].map(n => n.toFixed(3)).join(",") + " " + (v.net || "")).sort();
  assert.deepEqual(vias(b2), vias(board));
  assert.equal(b2.outline.length, board.outline.length);
  for (const p of board.outline) assert.ok(b2.outline.some(q => nearP(p, q)), "outline vertex " + p);
  // Schematic: every pin at the same place (after the export's page offset) on the same net partition.
  const off = sch.offset;
  const pinsOf = (doc, defs, shift = [0, 0]) => doc.items.filter(i => i.kind === "part").flatMap(i => A.pins(i, defs.get(i.def), "schematic")
    .map(p => ({key: i.ref + "." + p.number, at: [p.at[0] + shift[0], p.at[1] + shift[1]], id: i.id + "/" + p.number})));
  const p1 = pinsOf(sheet, d1, off), p2 = pinsOf(s2, d2);
  assert.equal(p2.length, p1.length);
  for (const p of p1) assert.ok(p2.some(q => q.key === p.key && nearP(q.at, p.at)), "pin " + p.key);
  const partition = (doc, defs, pins) => {
    const c = A.connectivity(doc, defs), groups = new Map();
    for (const p of pins) { const n = c.byPin.get(p.id); if (n == null) continue; if (!groups.has(n)) groups.set(n, []); groups.get(n).push(p.key); }
    return [...groups.values()].filter(g => g.length > 1).map(g => g.sort().join(",")).sort();
  };
  assert.deepEqual(partition(s2, d2, p2), partition(sheet, d1, p1));
  // Schematic and board parts are linked by KiCad's symbol paths.
  for (const part of s2.items.filter(i => i.kind === "part")) {
    const fp = b2.items.find(i => i.kind === "part" && i.ref === part.ref);
    if (fp) assert.equal(fp.link, part.link, part.ref + " link");
  }
  // Exporting the import again gives the same KiCad objects.
  const again = K.exportBoard(imported, b2);
  assert.equal(again.counts.segments, pcb.counts.segments);
  assert.equal(again.counts.vias, pcb.counts.vias);
  assert.equal(again.counts.pads, pcb.counts.pads);
  console.log("PASS round trip: " + pads + " pads, " + segs(b2).length + " segments, " + p2.length + " pins and their nets");
}

// ------------------------------------------------------------------ 2. KiCad 8 fixtures
{
  const files = ["demo.kicad_pro", "root.kicad_sch", "child.kicad_sch", "demo.kicad_pcb"].map(n => file(n, fixture(n)));
  const results = I.readSet(files);
  assert.equal(results.length, 4);
  assert.deepEqual(results[0].documents, []);
  const project = projectOf(results);
  A.validate(project);
  const defs = defsOf(project), board = project.documents.find(d => d.kind === "pcb");
  const root = project.documents.find(d => d.sourceName === "root.kicad_sch"), child = project.documents.find(d => d.sourceName === "child.kicad_sch");
  assert.ok(root && child && board);
  for (const d of project.documents) assert.equal(d.sourceProject, "demo");

  // Board: footprints, pads, nets.
  const R1 = board.items.find(i => i.ref === "R1"), J1 = board.items.find(i => i.ref === "J1");
  assert.equal(R1.angle, -90); assert.equal(R1.layer, "Top"); assert.equal(R1.value, "10k");
  const r1 = worldPads(R1, defs.get(R1.def));
  assert.ok(nearP(r1.find(p => p.n === "1").at, [20, 15.825]));
  assert.ok(nearP(r1.find(p => p.n === "2").at, [20, 14.175]));
  assert.deepEqual(R1.pinNets, {1: "SIG", 2: "GND"});
  // KiCad's corner ratio is the native one: a rounded rectangle with KiCad's 25% radius, not an outline.
  const rr = defs.get(R1.def).footprint.pads[0];
  assert.deepEqual([rr.shape, rr.roundrectRadiusRatio, rr.poly, rr.w, rr.h], ["roundrect", .25, undefined, .8, .95]);
  // Chamfered, trapezoid, custom and native rounded-rectangle pads.
  const U2 = board.items.find(i => i.ref === "U2"), shapes = defs.get(U2.def).footprint.pads;
  const byNum = n => shapes.find(q => q.number === n);
  assert.deepEqual(byNum("1").poly, [[-.6, -.3], [-.3, -.6], [.6, -.6], [.6, .6], [-.6, .6]], "chamfered top-left corner");
  assert.deepEqual(byNum("2").poly, [[-.7, .7], [.7, .7], [.3, -.7], [-.3, -.7]], "trapezoid");
  assert.deepEqual([byNum("3").shape, byNum("3").poly.length, byNum("3").w, byNum("3").h], ["custom", 4, 1.6, 1.8], "custom polygon as drawn");
  assert.equal(byNum("4").shape, "roundrect");
  assert.ok(near(defs.get(R1.def).footprint.pads[0].angle, 0));
  assert.equal(J1.layer, "Bottom");
  const j1 = worldPads(J1, defs.get(J1.def));
  assert.ok(nearP(j1.find(p => p.n === "1").at, [10, 10]));
  assert.ok(nearP(j1.find(p => p.n === "2").at, [10, 7.46]));
  const fpj = defs.get(J1.def).footprint;
  assert.equal(fpj.pads.find(p => p.n === "2" || p.number === "2").drill, 1);
  assert.equal(fpj.pads.find(p => p.plated === false).layer, "Multi");
  assert.equal(fpj.shapes.find(s => s.kind === "circle").layer, "Bottom silk");
  assert.ok(defs.get(R1.def).footprint.shapes.some(s => s.style === "package"), "F.Fab drawn as package outline");
  assert.ok(defs.get(R1.def).footprint.shapes.some(s => s.layer === "Mechanical 15"), "courtyard on Mechanical 15");
  // Tracks, arc track, vias.
  const tracks = board.items.filter(i => i.kind === "track");
  assert.equal(tracks.length, 4);
  const arc = tracks.find(t => t.points.length > 2);
  assert.ok(nearP(arc.points[0], [20, 20]) && nearP(arc.points.at(-1), [25, 25]));
  for (const p of arc.points) assert.ok(near(Math.hypot(p[0] - 25, p[1] - 20), 5, 2e-3), "arc radius");
  assert.ok(A.pathArc(arc) && nearP(arc.arc.c, [25, 20]) && near(arc.arc.r, 5), "the arc track stays a true arc");
  assert.equal(tracks.find(t => t.layer === "Inner 2").width, .3);
  const vias = board.items.filter(i => i.kind === "via");
  assert.equal(vias.length, 2);
  const blind = vias.find(v => v.fromLayer);
  assert.deepEqual([blind.fromLayer, blind.toLayer, blind.net], ["Top", "Inner 1", "GND"]);
  // Zones -> polygon pours; keepouts -> Keepout outlines.
  const pour = board.items.find(i => i.kind === "polygon");
  assert.deepEqual([pour.layer, pour.net, pour.clearance, pour.pourIndex, pour.removeDeadCopper, pour.reliefAirGap, pour.reliefConductorWidth],
    ["Bottom", "GND", .3, -2, false, .4, .45], "KiCad priority 2 fills before priority 0: pour index -2");
  if (globalThis.WafflePolygonPour) WafflePolygonPour.validate(pour);
  // The stored fill (filled_polygon) is the pour's current copper until a repour.
  const fill = board.pcbDrawing?.pours || [];
  assert.deepEqual(fill.map(r => [r.layer, r.net, r.polygon === pour.id, r.count, r.bounds]), [["Bottom", "GND", true, 1, [1, 1, 39, 34]]]);
  assert.ok(board.pcbDrawing.sourceFill && /^[0-9a-f]{16}$/.test(board.sourcePourSignature), "fill is stored for explicit source preparation");
  const keepouts = board.items.filter(i => i.kind === "graphic" && (i.layer === "Keepout" || i.keepout === true));
  // The board's F&B.Cu rule area on this four-layer board keeps out of Top and Bottom only, one keep-out on each.
  assert.deepEqual(keepouts.map(i => i.layer).sort(), ["Bottom", "Top", "Top"], "board (F&B.Cu) and footprint keepouts");
  assert.ok(keepouts.every(i => i.fill === true && i.closed === true), "rule areas import as filled keep-out areas");
  // KiCad's restrictions are the keep-out mask: tracks, vias and copper pour not allowed, pads allowed.
  assert.ok(keepouts.every(i => i.keepoutRestrictions === 7), "keep-out restrictions");
  assert.ok(board.notes.some(n => /Footprint-owned zones/.test(n)));
  // KiCad writes a footprint's zone outline in board coordinates, unlike its pads and drawings:
  // U2 sits at (30, 12) and its keepout stays where the board file puts it, not 30 mm further on.
  const fpKeepout = keepouts.find(i => i.points.some(p => nearP(p, [29, 14])));
  assert.ok(fpKeepout && [[31, 14], [31, 15], [29, 15]].every(q => fpKeepout.points.some(p => nearP(p, q))), "footprint zone keeps board coordinates");
  assert.ok(board.items.some(i => i.kind === "label" && i.text === "Atrium import" && i.layer === "Silk"));
  assert.ok(board.items.some(i => i.kind === "graphic" && i.fill && i.layer === "Silk"));
  // Outline: true arc and the circular cutout.
  assert.equal(board.boardShape.cutouts.length, 1);
  assert.ok(board.boardShape.contour.some(s => s.kind === "arc"));
  assert.ok(WaffleBoardShape.fresh(board), "outline is the flattening of the board shape");
  const box = A.bounds(board.outline);
  assert.ok(nearP(box.slice(0, 2), [0, 0]) && nearP(box.slice(2), [40, 35]));
  // Stackup and net classes.
  const stack = WaffleStackup.stored(board);
  assert.ok(stack, "stackup stored");
  assert.deepEqual(stack.layers.filter(l => l.key).map(l => [l.key, l.type]), [["Top", "Signal"], ["Inner 1", "Plane"], ["Inner 2", "Signal"], ["Bottom", "Signal"]]);
  assert.equal(board.thickness, 1.6);
  const rules = WaffleRules.stored(board, project);
  // The board's min_track_width is the limit; a class's track width is what new tracks get.
  assert.deepEqual(rules.defaults, {clearance: .2, trackWidth: .15});
  assert.deepEqual(["GND", "VCC", "SIG"].map(net => WaffleRules.query(board, "clearance", {net}, {project}).gap), [.3, .3, .2]);
  assert.deepEqual(["GND", "SIG"].map(net => WaffleRules.query(board, "width", {net}, {project}).preferred), [.5, .25]);
  const limits = WaffleRules.resolver(board,{project}).viaLimits;
  assert.deepEqual([limits("GND").diameter,limits("GND").drill,limits("GND").minDrill],[.8,.4,0]);
  assert.equal(board.sourcePourSignature, WafflePCBPours.signature(board, defs), "project net classes retain a verified source pour");
  assert.equal(WafflePolygonPour.inspectCopper(board,defs,{project}).source,"adopt");
  assert.ok(WafflePolygonPour.adopt(board,defs,{project},false));
  assert.equal(WafflePolygonPour.state(board, defs, {project}), "source");
  assert.equal(board.pcbDrawing.pours[0], fill[0], "inspection keeps the native KiCad fill geometry");

  // The project a board joins signs its fill, custom rules and all. It does not sign the fill of a board that lost an
  // object on the way (a via without a size), or of one that changed since it was signed.
  const custom = file("demo.kicad_dru", '(version 1) (rule "Via" (constraint via_diameter (min 0.7mm)))');
  const joined = (more, text = fixture(files[3].name)) => {
    const p = projectOf(I.readSet([files[0], file("demo.kicad_pcb", text.trim().replace(/\)$/, more + ")")), custom]));
    return [p.documents.find(d => d.kind === "pcb"), new Map(p.library.map(d => [d.id, d])), p];
  };
  const [ruled, , ruledProject] = joined(""), signed = (...board) => WafflePCBPours.matchesSignature(...joined(...board));
  assert.ok(WaffleRules.stored(ruled, ruledProject).list.some(rule => rule.diameterMin === .7));
  assert.ok(signed(""), "signed over the rules of its project");
  assert.ok(!signed('(via (at 5 5) (size 0) (drill 0) (layers "F.Cu" "B.Cu") (net 0))'), "an object that was left out");
  assert.ok(!signed("", fixture(files[3].name).replace("(end 40 0)", "(end 2000000 0)").replace("(start 40 0)", "(start 2000000 0)")), "an outline that was left out");
  ruled.items.find(i => i.kind === "track").points[0][0] += 1;
  const stamp = ruled.sourcePourSignature;
  WaffleImportLink.reconcile(ruledProject, [ruled]);
  assert.equal(ruled.sourcePourSignature, stamp, "a board that changed since");

  // Schematic: parts, power, labels, hierarchy, mirror, multi-unit.
  const parts = root.items.filter(i => i.kind === "part");
  assert.deepEqual(parts.map(p => p.ref).sort(), ["R1", "R2", "U1", "U1"]);
  const pin = (ref, n, doc = root) => {
    for (const p of doc.items.filter(i => i.kind === "part" && i.ref === ref)) {
      const hit = A.pins(p, defs.get(p.def), "schematic").find(x => x.number === n);
      if (hit) return hit.at;
    }
    return null;
  };
  assert.ok(nearP(pin("R1", "1"), [100, 46.19]) && nearP(pin("R1", "2"), [100, 53.81]));
  assert.ok(nearP(pin("R2", "1"), [116.19, 50]) && nearP(pin("R2", "2"), [123.81, 50]));
  assert.ok(nearP(pin("U1", "3"), [142.38, 47.46]) && nearP(pin("U1", "1"), [157.62, 50]));
  assert.ok(nearP(pin("U1", "5"), [157.62, 77.46]), "mirrored unit 2");
  assert.ok(nearP(pin("U1", "7"), [142.38, 80]));
  assert.ok(nearP(pin("R3", "1", child), [40, 30]));
  const u = parts.filter(p => p.ref === "U1");
  assert.equal(u[0].link, u[1].link, "units share one link");
  assert.equal(u[0].def, u[1].def, "one gated definition");
  const dual = defs.get(u[0].def);
  assert.equal(dual.symbol.parts, 2);
  assert.deepEqual(u.map(p => [p.unit, !!p.mirror]).sort(), [[1, false], [2, true]]);
  assert.equal(A.gateLabel(u.find(p => p.unit === 2), dual).ref, "U1B");
  assert.deepEqual(A.pins(u.find(p => p.unit === 2), dual, "schematic").map(q => q.number).sort(), ["5", "6", "7", "8"]);
  // Hidden power pins join their global net.
  assert.equal(root.items.filter(i => i.kind === "wire" && i.implicitNet && i.net === "VCC").length, 2);
  assert.equal(R1.link, parts.find(p => p.ref === "R1").link, "board and sheet linked");
  assert.equal(defs.get(parts.find(p => p.ref === "R1").def).footprintName, "R_0603");
  assert.equal(parts.find(p => p.ref === "R1").parameters.MPN, "RC0603-10K");
  const power = root.items.filter(i => i.kind === "power");
  assert.deepEqual(power.map(p => [p.text, p.style, p.direction, p.x, p.y]).sort(), [["+3V3", "bar", 1, 100, 46.19], ["GND", "gnd", 3, 142.38, 52.54]]);
  assert.ok(root.items.some(i => i.kind === "offsheet" && i.text === "OUT"));
  assert.equal(root.items.filter(i => i.kind === "netlabel" && i.text === "SIG").length, 2);
  assert.equal(root.items.filter(i => i.kind === "noerc").length, 1);
  assert.ok(root.items.some(i => i.kind === "label" && /Synthetic/.test(i.text)));
  const sym = root.items.find(i => i.kind === "sheetsymbol");
  assert.deepEqual([sym.name, sym.file, sym.entries[0].name, sym.entries[0].side, sym.entries[0].offset, sym.entries[0].io], ["Child", "child.kicad_sch", "IN", "left", 5, "input"]);
  assert.equal(sym.sheet, child.id, "sheet symbol linked to the child sheet");
  assert.ok(child.items.some(i => i.kind === "port" && i.text === "IN" && i.io === "input"));
  assert.ok(child.items.some(i => i.kind === "bus") && child.items.some(i => i.kind === "busentry"));
  // Nets by connectivity.
  const c = A.connectivity(root, defs), net = (ref, n) => {
    for (const p of root.items.filter(i => i.kind === "part" && i.ref === ref)) { const v = c.byPin.get(p.id + "/" + n); if (v) return v; }
    return null;
  };
  assert.equal(net("R1", "2"), "SIG"); assert.equal(net("R2", "1"), "SIG");
  assert.equal(net("U1", "2"), "GND"); assert.equal(net("U1", "1"), "OUT"); assert.equal(net("R1", "1"), "+3V3");
  assert.equal(net("R2", "2"), net("U1", "3"));
  if (globalThis.WaffleHierarchy?.project) {
    const h = WaffleHierarchy.project(project);
    assert.ok(h, "hierarchy resolves");
  }
  assert.equal(net("U1", "8"), "VCC");
  // Hidden power_in pin implicitNet wires follow move, rotate, mirror, undo and delete (#280).
  {
    const copyDoc = A.clone(root);
    const u1a = copyDoc.items.find(i => i.kind === "part" && i.ref === "U1" && i.unit === 1);
    const u1b = copyDoc.items.find(i => i.kind === "part" && i.ref === "U1" && i.unit === 2);
    const p8 = p => A.pins(p, dual, "schematic").find(q => q.number === "8").at;
    const oldA8 = p8(u1a).slice(), origItems = A.clone(copyDoc.items);
    const vccWires = () => copyDoc.items.filter(i => A.isImplicitWire(i) && i.net === "VCC");
    assert.equal(vccWires().length, 2);
    // Move U1A: its implicit VCC wire follows, no stranded wire at oldA8, U1A/8 stays on VCC.
    A.transformPart(copyDoc, u1a, dual, {x: u1a.x + 5.08, y: u1a.y + 2.54}, undefined, {defs});
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1a.id + "/8"), "VCC");
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1b.id + "/8"), "VCC");
    assert.ok(!vccWires().some(w => A.same(w.points[0], oldA8)), "no stranded VCC wire at old U1A pin 8");
    assert.ok(vccWires().some(w => A.same(w.points[0], p8(u1a))), "VCC wire moved to new U1A pin 8");
    // Rotate U1A 90° and mirror X: pin 8 stays on VCC and U1B's implicit wire stays intact (length 2).
    A.transformPart(copyDoc, u1a, dual, {angle: 90}, undefined, {defs});
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1a.id + "/8"), "VCC");
    assert.ok(vccWires().some(w => A.same(w.points[0], p8(u1a))));
    WaffleSchPlace.transformItems(copyDoc, defs, new Set([u1a.id]), "x");
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1a.id + "/8"), "VCC");
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1b.id + "/8"), "VCC");
    assert.ok(vccWires().every(w => w.points.length === 2), "mirror leaves other implicit wires valid");
    // Undo (snapshot restore) restores exact original items.
    copyDoc.items = A.clone(origItems);
    const u1aUndo = copyDoc.items.find(i => i.id === u1a.id);
    assert.ok(vccWires().some(w => A.same(w.points[0], oldA8)));
    // Delete U1A: removes U1A's lone VCC wire, leaves U1B's VCC wire intact.
    const drop = new Set([u1aUndo.id]);
    for (const w of A.implicitPinWires(copyDoc, defs, [u1aUndo], {selected: drop})) drop.add(w.id);
    copyDoc.items = copyDoc.items.filter(i => !drop.has(i.id));
    assert.equal(vccWires().length, 1, "deleting U1A removes only its lone VCC implicit wire");
    assert.equal(A.connectivity(copyDoc, defs).byPin.get(u1b.id + "/8"), "VCC");
  }
  // Gates and power ports survive the KiCad schematic export and a second import.
  const again = WaffleKiCadSchematic.exportSheet(project, root), [back] = I.readSet([file("again.kicad_sch", again.content)]);
  assert.deepEqual(back.documents[0].items.filter(i => i.kind === "power").map(p => p.text).sort(), ["+3V3", "GND"]);
  const bd = new Map(back.library.map(d => [d.id, d])), us = back.documents[0].items.filter(i => i.kind === "part" && i.ref === "U1");
  // kicad-schematic bakes a mirrored placement into its own library symbol, so the two
  // units may arrive as two gated definitions; each keeps both gates.
  assert.equal(us.length, 2); assert.ok(us.every(p => bd.get(p.def).symbol.parts === 2));
  assert.deepEqual(us.map(p => p.unit).sort(), [1, 2]);
  const shift = again.offset, pinsBack = p => A.pins(p, bd.get(p.def), "schematic").map(q => q.number + "@" + q.at.map(v => (v - 0).toFixed(2)).join(","));
  for (const orig of u) {
    const twin = us.find(p => p.unit === orig.unit), want = A.pins(orig, dual, "schematic").map(q => q.number + "@" + [q.at[0] + shift[0], q.at[1] + shift[1]].map(v => v.toFixed(2)).join(","));
    assert.deepEqual(pinsBack(twin).sort(), want.sort(), "unit " + orig.unit + " pins after the KiCad round trip");
  }
  console.log("PASS KiCad 8 fixtures: board, pad shapes, zones, stackup, rules, sheets, hierarchy, power, hidden power pins and gated symbols");
}

// ------------------------------------------------------------------ 3. KiCad 6 sheet, errors
{
  const [r] = I.readSet([file("legacy6.kicad_sch", fixture("legacy6.kicad_sch"))]);
  const part = r.documents[0].items.find(i => i.kind === "part");
  assert.equal(part.ref, "R9");
  assert.equal(part.angle, 180);
  assert.equal(part.showValue, false);
  const def = r.library.find(d => d.id === part.def);
  assert.ok(nearP(A.pins(part, def, "schematic").find(p => p.number === "1").at, [20, 23.81]));
  assert.throws(() => I.readSet([file("demo.kicad_pro", fixture("demo.kicad_pro"))]), /together with/);
  assert.throws(() => I.read("broken.kicad_pcb", enc.encode("(kicad_pcb (version 20240108)")), /broken\.kicad_pcb.*ends too early/);
  assert.throws(() => I.read("old.sch", enc.encode("EESchema Schematic File Version 4\n")), /Legacy KiCad/);
  assert.equal(I.handles("x.kicad_pcb") && I.handles("x.brd") && I.handles("x.json") && !I.handles("x.PcbDoc"), true);
  // Every fixture parses as S-expressions with balanced parentheses and quoted strings.
  const t = WaffleSexpr.parse('(a "b \\"q\\" (x)" (c 1.5 -2) (d (hide yes)) hide)');
  assert.deepEqual(t, ["a", 'b "q" (x)', ["c", "1.5", "-2"], ["d", ["hide", "yes"]], "hide"]);
  assert.ok(WaffleSexpr.flag(t, "hide") && WaffleSexpr.flag(t[3], "hide"));
  // Strings, comments and hidden fields as KiCad reads them (kicad-cli 10.0.9, netlist export).
  const strings = WaffleSexpr.parse('(a "\\x41\\101\\b\\t\\\\" "C:\\Parts\\q" b"c" #d\n  # a line (of comment\n "#e")');
  assert.deepEqual(strings, ["a", "AA\b\t\\", "C:\\Parts\\q", 'b"c"', "#d", "#e"]);
  assert.throws(() => WaffleSexpr.parse('(a "b\\'), /ends too early/);
  // More words than the reader remembers, each read twice, short and long.
  const words = Array.from({length: 40000}, (_, i) => (i * 7919).toString(36) + (i % 3 ? "" : "-longer-than-12"));
  assert.deepEqual(WaffleSexpr.parse("(" + words.map(w => w + " (" + w + ' "' + w + '")').join(" ") + ")"), words.flatMap(w => [w, [w, w]]));
  const named = '(kicad_sch (version 20231120) (lib_symbols (symbol "x:R" (symbol "R_1_1" (text "hide" (at 0 0 0)) (pin input line (at 0 0 0) (length 1) (name "hide") (number "1") hide))))' +
    '(symbol (lib_id "x:R") (at 10 10 0) (unit 1) (property "Reference" "R1" (at 0 0 0) (hide yes)) (property "Value" "hide" (at 0 0 0))))';
  const [{documents: [sheet], library: [symbol]}] = I.readSet([file("hide.kicad_sch", named)]), placed = sheet.items.find(i => i.kind === "part");
  assert.deepEqual([placed.value, placed.showValue, placed.showRef, symbol.symbol.pins[0].hidden, !!symbol.symbol.pins[0].hideName, symbol.symbol.shapes.filter(s => s.kind === "text").map(s => s.text)],
    ["hide", true, false, true, false, ["hide"]], "a text that says hide is not hidden");
  console.log("PASS KiCad 6 symbol_instances, error reporting and the S-expression reader");
}

// ------------------------------------------------------------------ 4. hostile input (all formats)
{
  require("../../app/packages/import-export-eagle-easyeda/import-eagle.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda-log.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda-pro.js");
  const quick = (what, fn) => { const t0 = Date.now(); const r = fn(); assert.ok(Date.now() - t0 < 3000, what + " took too long"); return r; };
  const clean = () => assert.equal(({}).polluted, undefined, "Object.prototype polluted");
  // S-expressions: nesting, truncation, prototype keys, non-finite numbers.
  quick("deep nesting", () => assert.throws(() => I.read("deep.kicad_pcb", enc.encode("(kicad_pcb " + "(".repeat(200000))), /too deeply/));
  quick("open string", () => assert.throws(() => I.read("s.kicad_sch", enc.encode('(kicad_sch "' + "x".repeat(1e6))), /ends too early/));
  const evil = '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user) (99 "constructor" user))' +
    ' (net 0 "") (net 1 "__proto__")' +
    ' (footprint "x:__proto__" (layer "F.Cu") (at 1 1) (property "Reference" "U9" (at 0 0)) (property "__proto__" "polluted") (property "constructor" "c")' +
    '  (pad "__proto__" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "__proto__")) (pad "2" smd constructor (at 2 0) (size 1 1) (layers "constructor")))' +
    ' (segment (start 1e400 0) (end 1 1) (width 0.2) (layer "F.Cu") (net 1)) (segment (start 1e7 0) (end 1 1) (width 0.2) (layer "F.Cu") (net 1)) (gr_line (start 0 0) (end 1 0) (layer "constructor")))';
  const [bad] = quick("prototype keys", () => I.readSet([file("evil.kicad_pcb", evil)]));
  clean();
  const U9 = bad.documents[0].items.find(i => i.ref === "U9");
  assert.ok(!Object.hasOwn(U9.pinNets, "__proto__") && Object.getPrototypeOf(U9.pinNets) === Object.prototype);
  assert.ok(bad.notes.some(n => /invalid coordinates/.test(n)), "non-finite track skipped");
  const pro = JSON.stringify({net_settings: {classes: [{name: "__proto__", clearance: 1}, {name: "Default", clearance: .2, track_width: .2, via_drill: .3}, {name: "ReDoS", clearance: .4}],
    netclass_assignments: {__proto__: "__proto__", constructor: "x"}, netclass_patterns: [
      {netclass: "Default", pattern: "*a*a*a*a*a*a*a*a*a*b"},
      {netclass: "ReDoS", pattern: "(a|aa)".repeat(30) + "b"},
      {netclass: "ReDoS", pattern: "aa?".repeat(30) + "b"}
    ]}});
  const brd = '(kicad_pcb (version 20240108) (net 0 "") (net 1 "' + "a".repeat(4000) + '") (net 2 "' + "a".repeat(32) + 'c") (segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net 1)) (segment (start 0 1) (end 1 1) (width 0.2) (layer "F.Cu") (net 2)))';
  const [, b2] = quick("wildcards", () => I.readSet([file("evil2.kicad_pro", pro), file("evil2.kicad_pcb", brd)]));
  clean(); assert.ok(b2.documents[0].rules);
  assert.ok(b2.documents[0].notes.some(n => n.includes("(a|aa)") && n.includes("does not match")), "chained alternation ReDoS pattern is skipped and noted");
  assert.ok(b2.documents[0].notes.some(n => n.includes("aa?") && n.includes("does not match")), "chained optional ReDoS pattern is skipped and noted");
  // S4-5: WaffleImportScrub.scrub must reject non-array truthy points/outline without throwing TypeError.
  const scrubbed = WaffleImportScrub.scrub({
    library: [{id: "d1", name: "D", symbol: {shapes: [{kind: "poly", points: "abc"}, {kind: "line", points: [[0, 0], [1, 0]]}], pins: []}, footprint: {shapes: [{kind: "poly", points: {0: [0, 0]}}], pads: []}}],
    documents: [{id: "doc1", kind: "pcb", name: "B", outline: "abc", items: [{id: "t1", kind: "track", points: "abc"}, {id: "t2", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [1, 0]]}], notes: []}],
    notes: []
  });
  assert.equal(scrubbed.library[0].symbol.shapes.length, 1, "symbol shape with non-array points rejected cleanly");
  assert.equal(scrubbed.library[0].footprint.shapes.length, 0, "footprint shape with non-array points rejected cleanly");
  assert.deepEqual(scrubbed.documents[0].items.map(i => i.id), ["t2"], "item with non-array points rejected cleanly");
  assert.deepEqual(scrubbed.documents[0].outline, [], "non-array outline cleared cleanly");
  // XML: entity expansion, nesting, prototype attributes.
  const laughs = '<?xml version="1.0"?><!DOCTYPE eagle [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>' +
    '<eagle><drawing><board><plain><text x="1" y="1" size="1" layer="21" __proto__="x" constructor="y">&c;&#x110000;</text></plain></board></drawing></eagle>';
  const [lol] = quick("billion laughs", () => I.readSet([{name: "lol.brd", bytes: enc.encode(laughs)}]));
  clean();
  assert.ok(lol.documents[0].items.some(i => i.kind === "label" && i.text.length < 20), "entities stay unexpanded");
  quick("XML nesting", () => assert.throws(() => I.read("deep.sch", enc.encode("<eagle>" + "<a>".repeat(100000))), /too deeply|truncated/));
  // EasyEDA: backtick parameters, Pro attributes, endless path commands.
  const std = JSON.stringify({head: {docType: "1"}, shape: ["LIB~0~0~__proto__`polluted`constructor`x`pre`U?`~0~0~g~0#@$PL~0 0 10 0~#000~1~0~none~g2~0#@$P~show~0~1~0~0~0~g3~0^^0~0^^M 0 0 h 10~#880000^^0~0~0~0~A~~~~^^1~0~0~0~1~~~~",
    "PT~M 0 0 Z 1 2 3 4 5 L 1 1 Z Z Z~#000~1~0~none~g4~0"]});
  quick("EasyEDA std", () => I.readSet([{name: "evil.json", bytes: enc.encode(std)}]));
  clean();
  const proLines = ['["DOCTYPE","PCB","1.8"]', '["COMPONENT","c",0,1,0,0,0,{"__proto__":{"polluted":1},"Designator":"U1"},0]',
    '["POLY","p",0,"",11,1,[[[[[[[[[[[[[0,0,"L",1,1]]]]]]]]]]]]],0]', '["PADNET","n",0,"c","__proto__","x"]'].join("\n");
  quick("EasyEDA pro", () => I.readSet([{name: "evil.epcb", bytes: enc.encode(proLines)}]));
  clean();
  // ZIP bombs: declared sizes, ratio, and a stream that inflates past its declared size.
  const u16 = n => [n & 255, n >> 8 & 255], u32 = n => [n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24];
  function zip(name, data, size, method = 8) {
    const nm = [...enc.encode(name)], local = [...u32(0x04034b50), 20, 0, 0, 0, ...u16(method), 0, 0, 0, 0, ...u32(0), ...u32(data.length), ...u32(size), ...u16(nm.length), 0, 0, ...nm, ...data];
    const cd = [...u32(0x02014b50), 20, 0, 20, 0, 0, 0, ...u16(method), 0, 0, 0, 0, ...u32(0), ...u32(data.length), ...u32(size), ...u16(nm.length), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(0), ...nm];
    return Uint8Array.from([...local, ...cd, ...u32(0x06054b50), 0, 0, 0, 0, 1, 0, 1, 0, ...u32(cd.length), ...u32(local.length), 0, 0]);
  }
  const zeros = I.base64("7cExAQAAAMKg9U9tBn+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIDXAA==");
  assert.equal(I.inflate(zeros, 200000).length, 200000);
  assert.throws(() => I.read("a.epro", zip("PCB/a.epcb", [...zeros], 1000)), /declared size/);
  assert.throws(() => I.read("b.epro", zip("PCB/b.epcb", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50 * 1024 * 1024)), /ratio|ZIP bomb/);
  assert.throws(() => I.read("c.epro", zip("PCB/c.epcb", [1, 2, 3], 300 * 1024 * 1024)), /expands beyond/);
  assert.throws(() => I.read("d.epro", Uint8Array.from([0x50, 0x4b, 3, 4, 1, 2, 3])), /not a ZIP|damaged|truncated/);
  assert.ok(I.wildcard("VCC*", "VCC_3V3") && !I.wildcard("*a*a*a*a*a*a*a*a*b", "a".repeat(4000)));
  console.log("PASS hostile input: nesting, truncation, prototype keys, entity expansion, wildcards, endless paths and ZIP bombs");
}

// ------------------------------------------------------------------ 5. boards as KiCad draws them
{
  for (const module of ["pcb-appearance","pcb-text","fab-outputs","format-2-units","format-2-values"])
    require(require("../support/app-source-paths.cjs").appFile(module+".js"));
  const source=`(kicad_pcb (version 20241229)
    (gr_rect (start 0 0) (end 80 80) (stroke (width .1) (type default)) (layer "Edge.Cuts"))
    (footprint "Test:Top" (layer "F.Cu") (at 40 50 180)
      (property "Reference" "R10" (at 2 -3 180) (layer "F.SilkS")
        (effects (font (size .8 1.2) (thickness .1))))
      (property "Value" "10K" (at -1 3 90) (layer "F.Fab") (hide yes)
        (effects (font (size .95 1.05) (thickness .115)) (justify top left))))
    (footprint "Test:Bottom" (layer "B.Cu") (at 32 20 30)
      (fp_text reference "C20" (at 2 4 60) unlocked (layer "B.SilkS")
        (effects (font (size 1 .65) (thickness .13) italic) (justify right bottom mirror)))
      (fp_text value "VALUE" (at 0 5 270) (layer "B.SilkS")
        (effects (font (size 1 1) (thickness .12)) (justify mirror)))))`;
  const p=projectOf(I.readSet([file("Silks.kicad_pcb",source)])), [board]=p.documents;
  A.validate(p);
  const [top,bottom]=board.items.filter(i=>i.kind==="part");
  const P=WafflePCBAppearance, T=WafflePCBText, V=WaffleFormat2Values;
  const [front]=P.sourceLabels(board,top), [back,value]=P.sourceLabels(board,bottom);
  assert.deepEqual(front,{field:"ref",at:[2,-3],angle:0,layer:"Silk",size:.8,justify:"center",mirrored:false,upright:true,fontWidth:1.2,width:.1,strokeFont:"kicad"});
  assert.equal(top.showValue,false);
  assert.equal(top.hiddenBoardLabels[0].layer,"Mechanical 13");
  assert.deepEqual(top.hiddenBoardLabels[0].at,[-1,3]);
  assert.equal(back.angle,-30);
  assert.equal(back.upright,false);
  assert.equal(back.justify,"bottom-right");
  assert.equal(back.mirrored,true);
  assert.equal(back.italic,true);
  assert.ok(nearP(A.world(front.at,top),[38,53],1e-9),"the field anchor is relative to the rotated placement");
  assert.ok(nearP(A.world(back.at,bottom),[32+Math.sqrt(3)+2,20+2*Math.sqrt(3)-1],1e-9));
  const topText=P.annotationText(top,front), backText=P.annotationText(bottom,back);
  assert.equal(top.angle+topText.angle,0,"an 180° field stays upright");
  assert.equal(bottom.angle+backText.angle,-60,"an unlocked field keeps its authored board rotation");
  const valueAngle=bottom.angle+P.annotationText(bottom,value).angle;
  assert.equal((valueAngle%360+360)%360,270,"a bottom-side locked quarter-turn reads upwards");
  const layout=T.layoutItem(topText), narrow=T.layoutItem({...topText,fontWidth:.8});
  assert.ok(near(layout.metrics[0]+layout.metrics[2],0,1e-9),"glyph advances are centered on the source anchor");
  assert.ok(nearP(layout.strokes[0].points[0],[-.7714285714285714,.3648952380952381],1e-9),"the first R stroke uses NewStroke's variable advance");
  assert.ok(near(layout.box[3]-layout.box[1],.9,1e-9),"a .8 mm cap plus its .1 mm physical pen");
  assert.ok(near((layout.metrics[2]-layout.metrics[0])/(narrow.metrics[2]-narrow.metrics[0]),1.5,1e-9));
  assert.deepEqual(T.paintBox(topText,{frame:top}),T.hitBox(topText,{frame:top}),"fast bounds follow the same nominal width");
  const mirrored=T.layoutItem(backText), plain=T.layoutItem({...backText,mirrored:false});
  assert.deepEqual(mirrored.strokes.map(s=>s.points),plain.strokes.map(s=>s.points.map(([x,y])=>[-x,y])));
  const nonItalic=T.layoutItem({...backText,mirrored:false,italic:false});
  assert.ok(near(plain.strokes[0].points[0][0]-nonItalic.strokes[0].points[0][0],1/168,1e-9),
    "KiCad italics shift this point by one eighth of its height above the glyph baseline");
  assert.deepEqual(plain.metrics,nonItalic.metrics,"italic glyphs keep their advance");
  assert.equal(P.annotationVisible(top,top.hiddenBoardLabels[0]),false);
  assert.notDeepEqual(T.layout("R10",topText).strokes,T.layout("R10",{...topText,strokeFont:undefined}).strokes);
  assert.match(T.layout("RΩ",topText).fallback,/bundled KiCad glyphs/);
  const trace=[];
  WaffleFabOutputs.analyse(p,board.id,{featureSource(feature,owner,member,layer){
    if(owner?.kind==="part" && feature.t==="stroke")trace.push({owner,layer,points:feature.points,width:feature.width});
  }});
  for(const [part,label] of [[top,front],[bottom,back],[bottom,value]]) {
    const wanted=T.toPrimitives(P.annotationText(part,label),{frame:part,layer:label.layer}).strokes;
    const plotted=trace.filter(s=>s.owner===part && s.layer===label.layer && s.width===label.width)
      .map(({points,width})=>({points,width}));
    assert.deepEqual(plotted,wanted,"production film uses the shared text primitives");
  }
  const native=V.encode({boardLabels:top.boardLabels,hiddenBoardLabels:top.hiddenBoardLabels});
  assert.equal(native.boardLabels[0].fontWidth,1200000);
  assert.equal(native.boardLabels[0].width,100000);
  assert.equal(native.hiddenBoardLabels[0].fontWidth,1050000);
  assert.deepEqual(V.decode(native).boardLabels,top.boardLabels);

  const exported=K.exportBoard(p,board).content;
  const reopened=projectOf(I.readSet([file("Silks.kicad_pcb",exported)])).documents[0];
  const [againTop,againBottom]=reopened.items.filter(i=>i.kind==="part");
  assert.deepEqual(againTop.boardLabels,top.boardLabels,"re-export keeps visible refs as editable footprint fields");
  assert.deepEqual(againTop.hiddenBoardLabels,top.hiddenBoardLabels,"the hidden value retains its style");
  assert.deepEqual(againBottom.boardLabels,bottom.boardLabels,"both back-side fields survive re-export");
  console.log("PASS KiCad field text geometry, upright and mirrored placements, shared film strokes and physical-unit round trip");
}

{
  const source = `(kicad_pcb (version 20241229)
    (gr_rect (start 0 0) (end 40 30) (stroke (width .1) (type default)) (layer "Edge.Cuts"))
    (gr_poly (pts (xy 1 1) (xy 4 1) (xy 3 3))
      (stroke (width .2) (type solid)) (fill yes) (layer "F.SilkS"))
    (footprint "Test:Back" (layer "B.Cu") (at 20 20 90)
      (fp_poly (pts (xy 1 0) (xy 2 0) (xy 1 1))
        (stroke (width .12) (type solid)) (fill yes) (layer "B.SilkS"))
      (fp_poly (pts (xy 3 0) (xy 4 0) (xy 3 1))
        (stroke (width 0) (type solid)) (fill yes) (layer "B.SilkS"))))`;
  const p = projectOf(I.readSet([file("Filled outlines.kicad_pcb",source)])), [board] = p.documents;
  const placed = board.items.find(i => i.kind === "part");
  placed.mirror = true;
  const shapes = p.library.find(def => def.id === placed.def).footprint.shapes;
  const V = WaffleFormat2Values;
  assert.equal(V.decode(V.encode(shapes[0])).strokeOutline,true);
  assert.equal(shapes[1].strokeOutline,undefined);
  const model = WaffleFabOutputs.analyse(p,board.id);
  const outline = layer => model.layers.get(layer).filter(f => f.t === "stroke");
  const regions = layer => model.layers.get(layer).filter(f => f.t === "region");
  assert.equal(outline("Silk").length,1);
  assert.equal(regions("Silk").length,1);
  assert.deepEqual(outline("Silk")[0].points,[[1,1],[4,1],[3,3],[1,1]]);
  assert.equal(outline("Silk")[0].width,.2);
  assert.equal(outline("Bottom silk").length,1,"a filled zero-width shape contributes no line stroke");
  assert.equal(regions("Bottom silk").length,2);
  const back = outline("Bottom silk")[0];
  assert.equal(back.width,.12);
  assert.ok(back.points.every((p,i) => nearP(p,[[20,21],[20,22],[21,21],[20,21]][i],1e-9)),
    "the stroke follows the same rotated and mirrored boundary as the fill");
  assert.deepEqual(back.points.slice(0,-1),regions("Bottom silk")[0].points);
  console.log("PASS KiCad filled graphics retain explicit positive boundary widths without adding zero-width outlines");
}

// KiCad 5 wrote a footprint's own designator and value as %R and %V in its other texts; KiCad reads them
// as ${REFERENCE} and ${VALUE} (its upgrade rewrites them), so the fab layer shows the part's values.
{
  const source = `(kicad_pcb (version 20171130) (layers (0 F.Cu signal) (37 F.SilkS user) (49 F.Fab user))
    (module "Old" (layer F.Cu) (at 10 10) (fp_text reference R7 (at 0 -2) (layer F.SilkS)) (fp_text value 10k (at 0 2) (layer F.Fab))
      (fp_text user %R (at 0 0) (layer F.Fab)) (fp_text user %V (at 0 1) (layer F.Fab)) (fp_text user "%R and more" (at 0 1.5) (layer F.Fab))))`;
  const [read] = I.readSet([file("legacy.kicad_pcb", source)]);
  const texts = read.library.flatMap(d => d.footprint?.shapes || []).filter(s => s.kind === "text").map(s => s.text);
  assert.deepEqual(texts, [".Designator", ".Comment", "%R and more"], "%R and %V are the footprint's fields; other text is as written");
  console.log("PASS KiCad 5 footprint texts %R and %V read as the part's designator and value");
  // A KiCad 5 polygon says nothing about its fill and is filled, a line-width circle is not, and "virtual" means out of the BOM.
  const logo = `(module Logo (layer F.Cu) (attr virtual) (fp_poly (pts (xy 0 0) (xy 2 0) (xy 1 1)) (layer F.SilkS) (width 0.1))
    (fp_circle (center 0 0) (end 1 0) (layer F.SilkS) (width 0.1)) (fp_circle (center 0 0) (end 1 0) (layer F.SilkS) (width 0)))`;
  const filled = d => d.footprint.shapes.filter(s => s.layer === "Silk").map(s => !!s.fill);
  const old = WaffleLibraryImportKiCad.readFootprint(logo, {file: "Logo.kicad_mod"}).def;
  const [placedLogo] = I.readSet([file("Logo.kicad_pcb", `(kicad_pcb (version 20171130) (layers (0 F.Cu signal) (37 F.SilkS user)) ${logo.replace("(attr", "(at 5 5) (attr")})`)]);
  assert.deepEqual([filled(old), filled(placedLogo.library[0])], [[true, false, true], [true, false, true]]);
  assert.deepEqual([old.excludeFromBOM, old.parameters["Board only"], placedLogo.documents[0].items.find(i => i.kind === "part").excludeFromBOM], [true, undefined, true]);
}

{
  const {pointSeg} = require("../support/segment-distance.cjs");
  const source = `(kicad_pcb (version 20240108)
    (gr_poly (pts (arc (start -6 0) (mid 0 -6) (end 6 0)) (xy 6 4) (xy -6 4))
      (stroke (width 0)) (fill yes) (layer "F.SilkS")))`;
  const [board] = I.readSet([file("curved-area.kicad_pcb", source)])[0].documents;
  const art = board.items.find(item => item.kind === "graphic");
  assert.deepEqual(art.points[0], [-6, 0]);
  assert.ok(art.points.some(p => p[0] === 6 && p[1] === 0), "authored end survives sampling");
  for (let i = 0; i <= 512; i++) {
    const t = i * Math.PI / 512, at = [6 * Math.cos(t), -6 * Math.sin(t)];
    const miss = Math.min(...art.points.slice(1).map((b, j) => pointSeg(at, art.points[j], b)));
    assert.ok(miss <= .005, "KiCad polygon chord error " + miss);
  }
}

// ------------------------------------------------------------------ 5b. parametric pads, arc tracks, paste-only pads, margins, slots
// KiCad's corner ratio and arcs stay parametric; a pad's
// layers decide its copper, mask opening and paste; solder mask and paste margins resolve pad,
// then footprint, then board; oval drills are slots in the drill file.
{
  require("../../app/packages/pcb-editing/pcb-appearance.js"); require("../../app/shared/encoding-crypto/zip.js"); require("../../app/packages/fab-outputs/fab-outputs.js");
  const C = require("./gerber-compare.cjs");
  const boardText = (version, fpMask) => `(kicad_pcb (version ${version}) (generator "pcbnew")
 (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (35 "F.Paste" user) (36 "B.Paste" user) (39 "F.Mask" user) (40 "B.Mask" user) (44 "Edge.Cuts" user))
 (setup (pad_to_mask_clearance 0.05) (pad_to_paste_clearance -0.02) (pad_to_paste_clearance_ratio 0.025))
 (net 0 "") (net 1 "A")
 (footprint "T:Fp" (layer "F.Cu") (at 10 10) (solder_mask_margin ${fpMask}) (solder_paste_margin 0.01) (uuid "70000000-0000-4000-8000-000000000001")
  (property "Reference" "U1" (at 0 -3 0) (layer "F.SilkS"))
  (pad "1" smd roundrect (at 0 0) (size 1 2) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.3) (net 1 "A"))
  (pad "2" smd rect (at 2 0) (size 1 1) (layers "F.Cu" "F.Mask") (solder_mask_margin 0.2))
  (pad "3" smd rect (at 4 0) (size 1 1) (layers "F.Cu"))
  (pad "" smd roundrect (at 6 0) (size 0.5 0.8) (layers "F.Paste") (roundrect_rratio 0.25))
  (pad "4" thru_hole oval (at 8 0 90) (size 1.1 1.7) (drill oval 0.6 1.2) (layers "*.Cu" "*.Mask") (net 1 "A"))
  (pad "5" smd rect (at 10 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask") (solder_paste_margin 0.05) (solder_paste_margin_ratio -0.1)))
 (footprint "T:Bare" (layer "F.Cu") (at 30 10) (uuid "70000000-0000-4000-8000-000000000002")
  (property "Reference" "U2" (at 0 -3 0) (layer "F.SilkS"))
  (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))
 (arc (start 0 5) (mid 3 2) (end 6 5) (width 0.2) (layer "F.Cu") (net 1) (uuid "70000000-0000-4000-8000-000000000003"))
 (gr_rect (start 0 0) (end 45 20) (stroke (width 0.1)) (layer "Edge.Cuts")))`;
  const load = (version, fpMask) => {
    const project = projectOf(I.readSet([file("t.kicad_pcb", boardText(version, fpMask))])), board = project.documents.find(d => d.kind === "pcb"), defs = defsOf(project);
    const pads = ref => defs.get(board.items.find(i => i.ref === ref).def).footprint.pads;
    return {project, board, pads, u1: n => pads("U1").find(p => p.number === n)};
  };
  const {project, board, pads, u1} = load(20240108, 0.1);
  // D: the corner ratio and the arc.
  assert.deepEqual([u1("1").shape, u1("1").roundrectRadiusRatio, u1("1").poly], ["roundrect", .3, undefined]);
  const arc = board.items.find(i => i.kind === "track");
  assert.ok(A.pathArc(arc), "a native arc whose projection matches it");
  assert.ok(nearP(arc.arc.c, [3, 5]) && near(arc.arc.r, 3) && arc.arc.ccw === false && near(A.arcSweep(arc.arc), -180), "start, mid, end through the top");
  assert.ok(nearP(arc.points[0], [0, 5]) && nearP(arc.points.at(-1), [6, 5]) && arc.points.some(p => nearP(p, [3, 2])));
  // E: a paste-only pad is an aperture on the paste film, not a copper pad or a pin.
  // Pad 1's paste, grown by a share of each side, is an aperture too: 1 + 2(0.01 + 0.025) by 2 + 2(0.01 + 0.05).
  const [grown, aperture] = pads("U1").filter(p => p.layer === "Top paste");
  assert.deepEqual([grown.number, grown.shape, grown.w, grown.h, grown.roundrectRadiusRatio, u1("1").noPaste], ["", "roundrect", 1.07, 2.12, .3, true]);
  assert.deepEqual([aperture.number, aperture.shape, aperture.w, aperture.h, aperture.maskExpansion, aperture.pasteExpansion], ["", "roundrect", .5, .8, undefined, undefined]);
  assert.equal(pads("U1").filter(p => p.layer === "Top").length, 4, "pads 1, 2, 3 and 5 are top copper");
  // Layers: no F.Mask tents the opening; no F.Paste shrinks the paste to nothing.
  assert.deepEqual([u1("2").tent, u1("2").noPaste, u1("3").tent, u1("3").noPaste, u1("1").tent, u1("1").noPaste], [undefined, true, {top: true}, true, undefined, true]);
  // F: Resolve both the absolute margin and the paste ratio independently at each tier.
  // On a square pad the ratio of each side is one margin (0.05 - 0.1 x 1 = -0.05 for pad 5).
  assert.deepEqual(["1", "2", "3", "4", "5"].map(n => u1(n).maskExpansion), [.1, .2, .1, .1, .1]);
  assert.deepEqual([u1("5").pasteExpansion, pads("U2")[0].maskExpansion, pads("U2")[0].pasteExpansion], [-.05, .05, .005]);
  // Before KiCad 9 a local 0 inherits; from KiCad 9 it is an override.
  assert.equal(load(20240108, 0).u1("1").maskExpansion, .05);
  assert.equal(load(20241229, 0).u1("1").maskExpansion, 0);
  // G: the oval drill is a slot along the pad's Y axis (KiCad X 0.6, Y 1.2).
  assert.deepEqual([u1("4").drill, u1("4").slotLength, u1("4").slotAngle], [.6, 1.2, 90]);
  // Outputs: films and drill file as KiCad plots them.
  const result = WaffleFabOutputs.build(project, board.id, {date: new Date("2025-01-01T00:00:00Z")});
  const out = suffix => result.files.find(f => f.name.endsWith(suffix)).content;
  const flashes = suffix => C.parseGerber(out(suffix)).flashes;
  assert.equal(flashes(".GTL").length, 6, "the paste aperture plots no copper");
  assert.equal(flashes(".GTS").length, 5, "pad 3 (no F.Mask) has no mask opening");
  assert.equal(flashes(".GTP").length, 4, "paste: pads 1 and 5, the aperture and U2");
  const drill = C.parseExcellon(out("-Plated.TXT"));
  assert.deepEqual([drill.hits.length, drill.slots.length], [0, 1]);
  const slot = drill.slots[0], len = Math.hypot(slot.b[0] - slot.a[0], slot.b[1] - slot.a[1]);
  // The pad turns 90 degrees, so the slot runs along the board's X axis: 1.2 long overall, 0.6 wide.
  assert.ok(near(len, .6) && near(slot.a[1], slot.b[1]) && nearP([(slot.a[0] + slot.b[0]) / 2, slot.a[1]], [18, 10]) && near(slot.d, .6), "a horizontal slot at the pad");
  console.log("PASS KiCad roundrect ratios, arc tracks, paste-only pads, mask and paste margins and oval slots");
}

// ------------------------------------------------------------------ 5c. copper, mask, paste and stackup as KiCad plots them
// Lands off their hole, holes with a mask opening only, custom pads, pad and via stacks, drawings that open the
// mask, zone cutouts and zones off copper. With KICAD_CLI set, KiCad's own Gerbers of the board are the judge.
{
  const C = require("./gerber-compare.cjs"), os = require("node:os"), cp = require("node:child_process");
  let serial = 0;
  const id = () => `(uuid "71000000-0000-4000-8000-${String(++serial).padStart(12, "0")}")`;
  const part = (ref, x, y, pads, extra = "") => `(footprint "T:${ref}" (layer "F.Cu") ${id()} (at ${x} ${y}) (property "Reference" "${ref}" (at 0 -3 0) (layer "F.Fab") ${id()}) ${extra}
    ${pads.map(p => `(pad ${p} ${id()})`).join("\n    ")})`;
  const line = 'stroke (width 0.2) (type solid)';
  const zone = (layer, net, outlines, fills, extra = "") => `(zone (net ${net}) (net_name "${["", "A", "B"][net]}") (layer "${layer}") ${id()} (hatch edge 0.5) ${extra} (connect_pads ${net === 2 ? "no " : ""}(clearance 0.2)) (min_thickness 0.2)
    (filled_areas_thickness no) (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3) (island_removal_mode 1)) ${outlines.map(o => `(polygon (pts ${o}))`).join(" ")} ${fills.map(o => `(filled_polygon (layer "${layer}") (pts ${o}))`).join(" ")})`;
  const box = (a, b, c, d) => `(xy ${a} ${b}) (xy ${c} ${b}) (xy ${c} ${d}) (xy ${a} ${d})`;
  const text = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4")
 (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" power) (2 "B.Cu" signal) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user)
  (17 "Dwgs.User" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (39 "User.1" user) (57 "User.10" user))
 (setup (pad_to_mask_clearance 0.05) (tenting (front yes) (back yes)))
 (net 0 "") (net 1 "A") (net 2 "B")
 ${part("OFF", 5, 5, ['"1" smd rect (at 0 0 30) (size 3 2) (drill (offset 0.8 0.3)) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "A")', '"2" thru_hole oval (at 5 0 30) (size 3 2) (drill 1 (offset 0.8 0.3)) (layers "*.Cu" "*.Mask") (net 2 "B")'])}
 ${part("HOLE", 17, 5, ['"" np_thru_hole circle (at 0 0) (size 3 3) (drill 1.5) (layers "*.Mask")', '"" np_thru_hole circle (at 4 0) (size 3 3) (drill 1.5) (layers "F.Mask")', '"" np_thru_hole rect (at 9 0) (size 4 3) (drill 1.5) (layers "*.Mask")',
    '"9" thru_hole circle (at 14 0) (size 2 2) (drill 1) (layers "*.Mask") (net 1 "A")'])}
 ${part("PASTE", 5, 11, ['"1" smd rect (at 0 0) (size 3 1) (layers "F.Cu" "F.Mask" "F.Paste") (solder_paste_margin_ratio -0.1)', '"2" thru_hole oval (at 5 0) (size 2 3) (drill oval 1 2) (layers "*.Cu" "*.Mask" "F.Paste") (solder_paste_margin -0.1)',
    '"" smd rect (at 9 0) (size 2 1) (layers "F.Mask" "F.Paste")', '"4" smd trapezoid (at 13 0) (size 2 1) (rect_delta 0 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (solder_paste_margin_ratio -0.1)'])}
 ${part("CUSTOM", 25, 11, [`"1" smd custom (at 0 0 45) (size 1 1) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "A") (options (clearance outline) (anchor circle)) (primitives (gr_line (start 0 0) (end 2 0) (width 0.4)) (gr_line (start 0 0) (end 0 2) (width 0.4)))`,
    `"2" smd custom (at 5 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 2 "B") (options (clearance outline) (anchor rect)) (primitives (gr_poly (pts ${box(-1, -1, 1, 1)}) (width 0.2) (fill yes)) (gr_poly (pts ${box(2, -1, 3, 1)}) (width 0) (fill yes)))`])}
 ${part("LAYERS", 5, 17, ['"1" smd rect (at 0 0) (size 3 2) (layers "F.Cu" "B.Cu" "F.Mask") (net 1 "A")',
    `"2" thru_hole circle (at 5 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") (net 2 "B") (padstack (mode front_inner_back) (layer "Inner" (shape circle) (size 1.2 1.2)) (layer "B.Cu" (shape rect) (size 2.5 1.5)))`])}
 ${part("TIE", 17, 17, ['"1" smd circle (at -0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 1 "A")', '"2" smd circle (at 0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 2 "B")'],
    `(net_tie_pad_groups "1, 2") (fp_poly (pts ${box(-.5, -.15, .5, .15)}) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu") ${id()}) (fp_text user "TIE" (at 0 2 0) (layer "F.SilkS" knockout) ${id()} (effects (font (size 1 1) (thickness 0.15))))`)}
 (gr_line (start 22 17) (end 26 18) (${line}) (layers "F.Cu" "F.Mask") (solder_mask_margin 0.1) ${id()})
 (gr_poly (pts ${box(28, 16, 31, 18)}) (${line}) (fill yes) (layers "F.Cu" "F.Mask") ${id()})
 (segment (start 22 20) (end 26 21) (width 0.4) (layers "F.Cu" "F.Mask") (net 1) ${id()})
 (gr_rect (start 28 20) (end 32 23) (${line}) (radius 1) (fill yes) (layer "F.Cu") ${id()})
 (gr_line (start 1 39) (end 3 39) (${line}) (layer "Dwgs.User") ${id()}) (gr_line (start 4 39) (end 6 39) (${line}) (layer "User.1") ${id()}) (gr_line (start 7 39) (end 9 39) (${line}) (layer "User.10") ${id()})
 (via (at 3 22) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (tenting (front no) (back yes)) (net 1) ${id()})
 (via blind (at 5 22) (size 0.6) (drill 0.3) (layers "F.Cu" "In1.Cu") (net 1) ${id()})
 (via buried (at 7 22) (size 0.6) (drill 0.3) (layers "In1.Cu" "In2.Cu") (net 1) ${id()})
 (via micro (at 9 22) (size 0.4) (drill 0.15) (layers "F.Cu" "In1.Cu") (net 1) ${id()})
 (via (at 11 22) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (filling yes) (capping yes) (net 1) ${id()}
  (padstack (mode front_inner_back) (layer "Inner" (size 0.5)) (layer "B.Cu" (size 1.2))) (backdrill (size 0.5) (layers "B.Cu" "In2.Cu")))
 ${zone("F.Cu", 1, [box(2, 26, 18, 37), box(5, 29, 9, 32)], ["(xy 2 26) (xy 18 26) (xy 18 37) (xy 2 37) (xy 2 29) (xy 5 29) (xy 5 32) (xy 9 32) (xy 9 29) (xy 2 29)"], "(priority 1)")}
 ${zone("F.Cu", 2, [box(4, 28, 28, 34)], [box(18.2, 28, 28, 34), box(5.2, 29.2, 8.8, 31.8)])}
 ${zone("F.SilkS", 0, [box(30, 26, 38, 30)], [box(30, 26, 38, 30)])}
 ${zone("F.Mask", 0, [box(30, 32, 38, 34)], [box(30, 32, 33, 34), box(35, 32, 38, 34)])}
 ${zone("F.Paste", 0, [box(30, 35, 38, 36)], [])}
 (gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (radius 2) (fill no) (layer "Edge.Cuts") ${id()}))`;
  const [read] = I.readSet([file("films.kicad_pcb", text)]), project = projectOf([read]), board = project.documents.find(d => d.kind === "pcb"), defs = defsOf(project);
  const pads = ref => defs.get(board.items.find(i => i.ref === ref).def).footprint.pads, one = (ref, number, layer) => pads(ref).filter(p => p.number === number && (!layer || p.layer === layer));
  const size = p => [p.shape, p.w, p.h], c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6), turn = [.8 * c + .3 * s, -.8 * s + .3 * c];
  // A pad without a hole is where its copper is; a hole stays, and its lands move.
  const [moved] = one("OFF", "1"), [drilled] = one("OFF", "2");
  assert.ok(nearP([moved.x, moved.y], turn, 1e-5), "an offset surface pad");
  assert.deepEqual([drilled.x, drilled.y, drilled.drill], [5, 0, 1]);
  for (const layer of ["Top", "Mid", "Bottom"]) assert.ok(nearP([drilled.padStack[layer].x - 5, drilled.padStack[layer].y], turn, 1e-5), "the land beside its hole on " + layer);
  // A hole whose pad names mask layers only has no copper: its size is the opening.
  const [round, front, square, , ...rest] = pads("HOLE").filter(p => p.number === "" && p.layer === "Multi");
  assert.equal(rest.length, 0);
  assert.deepEqual([round, front].map(p => [p.plated, p.w, p.drill, p.maskExpansion, p.tent]), [[false, 1.5, 1.5, .75, undefined], [false, 1.5, 1.5, .75, {bottom: true}]]);
  assert.deepEqual([square.w, square.tent, ...pads("HOLE").filter(p => / mask$/.test(p.layer)).map(p => [p.layer, ...size(p)])], [1.5, {top: true, bottom: true}, ["Top mask", "rect", 4, 3], ["Bottom mask", "rect", 4, 3]]);
  assert.deepEqual([one("HOLE", "9")[0].w, one("HOLE", "9")[0].maskExpansion], [2, .05], "a plated hole has copper whichever layers its pad names");
  // Paste: a share of each side, on a drilled pad, and one opening for each film a pad without copper names.
  assert.deepEqual(pads("PASTE").filter(p => p.layer === "Top paste").map(size), [["rect", 2.4, .8], ["oval", 1.8, 2.8], ["rect", 2, 1]]);
  assert.deepEqual(pads("PASTE").filter(p => p.layer === "Top mask").map(size), [["rect", 2, 1]]);
  assert.equal(one("PASTE", "4")[0].pasteExpansion, -.2, "a trapezoid shrinks all round, by a share of its width");
  // A custom pad is the copper its anchor and primitives make together, not their hull.
  const [ell] = one("CUSTOM", "1"), [body, island] = one("CUSTOM", "2"), area = p => Math.abs(p.poly.reduce((sum, q, i) => { const r = p.poly[(i + 1) % p.poly.length]; return sum + q[0] * r[1] - r[0] * q[1]; }, 0) / 2);
  assert.ok(area(ell) > 2 && area(ell) < 2.4, "two strokes from a round anchor: " + area(ell));
  assert.ok(near(area(body), 4 + 4 * 2 * .1 + Math.PI * .01, 5e-3) && near(area(island), 2, 1e-6) && nearP([island.x, island.y], [7.5, 0]), "an outline with its line, and a piece apart from the anchor");
  assert.deepEqual(one("LAYERS", "1").map(p => [p.layer, p.tent]), [["Top", undefined], ["Bottom", {bottom: true}]]);
  assert.deepEqual(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => size(one("LAYERS", "2")[0].padStack[l])), [["round", 2, 2], ["round", 1.2, 1.2], ["round", 1.2, 1.2], ["rect", 2.5, 1.5]]);
  const tie = defs.get(board.items.find(i => i.ref === "TIE").def).footprint;
  assert.deepEqual([tie.netTie, tie.netTieGroups, tie.shapes.find(x => x.kind === "text").inverted], [true, [["1", "2"]], true]);
  // Drawings and tracks on a mask layer as well open it.
  const drawn = (kind, layer) => board.items.filter(i => i.kind === kind && i.layer === layer);
  assert.deepEqual(drawn("track", "Top").map(i => i.maskExpansion).sort(), [.05, .1], "a track by the board's margin, a line by its own");
  assert.ok(drawn("graphic", "Top mask").some(i => near(i.width, .3) && i.strokeOutline), "a filled drawing opens the mask past its line");
  const rounded = drawn("graphic", "Top").find(i => i.points.some(p => nearP(p, [28, 21])));
  assert.ok(rounded.points.length > 8 && !rounded.points.some(p => nearP(p, [28, 20])), "a rectangle with rounded corners");
  assert.deepEqual(["Mechanical", "Mechanical 32", "Mechanical 10"].map(l => drawn("graphic", l).length), [1, 1, 1], "Dwgs.User, User.1 and User.10 stay apart");
  // Vias: span, opening, a land and a backdrill of their own.
  const [open, blind, buried, micro, stack] = board.items.filter(i => i.kind === "via");
  assert.deepEqual([open, blind, buried, micro].map(v => [v.fromLayer, v.toLayer, v.microvia]), [[undefined, undefined, undefined], ["Top", "Inner 1", undefined], ["Inner 1", "Inner 2", undefined], ["Top", "Inner 1", true]]);
  assert.deepEqual([open.tent, blind.tent], [{top: false, bottom: true}, {top: true, bottom: true}]);
  assert.deepEqual([stack.padStack.Bottom.diameter, stack.padStack["Inner 1"].diameter, stack.backdrill.diameter, !!stack.ipc4761], [1.2, .5, .5, true]);
  // No stackup in the file: KiCad's own, with every copper layer of the board.
  assert.deepEqual(board.stackup.layers.filter(l => l.key).map(l => [l.key, l.type]), [["Top", "Signal"], ["Inner 1", "Signal"], ["Inner 2", "Plane"], ["Bottom", "Signal"]]);
  assert.ok(near(board.stackup.layers.reduce((sum, l) => sum + l.thickness, 0), 1.6, 1e-5));
  // A cutout is its zone's alone: the pour of the other zone fills it.
  const pours = board.items.filter(i => i.kind === "polygon"), copper = WafflePolygonPour.repourAll(board, defs, {reuse: false, project}).regions;
  const covers = (net, p) => copper.some(r => r.net === net && WafflePCBPours.contours(r).reduce((odd, xy) => WaffleGeometry.inRing(p, Array.from({length: xy.length / 2}, (_, i) => [xy[2 * i], xy[2 * i + 1]])) ? !odd : odd, false));
  assert.deepEqual(pours.map(i => [i.net, i.connectStyle, i.viaConnectStyle]), [["A", "relief", "direct"], ["B", "none", "direct"]], "KiCad joins vias to a zone whose pads stay apart");
  assert.deepEqual([covers("A", [7, 30.5]), covers("B", [7, 30.5]), covers("A", [12, 30.5]), covers("B", [12, 30.5])], [false, true, true, false]);
  // Zones off copper are their stored fill, as artwork.
  assert.deepEqual([drawn("graphic", "Silk").length, drawn("graphic", "Top mask").filter(i => !i.strokeOutline).length], [1, 2]);
  assert.ok(board.notes.some(n => /^3 stored zone fills on non-copper layers imported as artwork \(Top Solder 2, Top Overlay 1\)|^3 stored zone fills.*\(Top Overlay 1, Top Solder 2\)/.test(n)), "the kept fills, per layer");
  assert.ok(board.notes.some(n => /Zones on F\.Paste without a stored fill were omitted/.test(n)));
  if (process.env.KICAD_CLI) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-kicad-films-")), source = path.join(temp, "films.kicad_pcb");
    try {
      fs.writeFileSync(source, text);
      const films = {"F.Cu": "GTL", "In1.Cu": "G1", "In2.Cu": "G2", "B.Cu": "GBL", "F.Mask": "GTS", "B.Mask": "GBS", "F.Paste": "GTP", "B.Paste": "GBP"};
      const run = cp.spawnSync(process.env.KICAD_CLI, ["pcb", "export", "gerbers", "--no-protel-ext", "-l", Object.keys(films).join(","), "-o", temp + "/", source], {encoding: "utf8"});
      assert.equal(run.status, 0, run.stderr);
      const fab = WaffleFabOutputs.build(project, board.id, {date: new Date("2025-01-01T00:00:00Z"), origin: "absolute"}), px = .02;
      for (const [layer, suffix] of Object.entries(films)) {
        const ours = fab.files.find(f => f.name.endsWith("." + suffix));
        assert.ok(ours || layer === "B.Paste", "a film for " + layer);
        const [a, b] = [fs.readFileSync(path.join(temp, "films-" + layer.replace(".", "_") + ".gbr"), "latin1"), ours?.content ?? ""].map(C.parseGerber);
        const grid = C.gridFor([a.bbox, b.bbox], px), kicad = C.rasterize(a.shapes, grid), waffle = C.rasterize(b.shapes, grid);
        let missing = 0, added = 0;
        for (let i = 0; i < kicad.length; i++) if (kicad[i] !== waffle[i]) kicad[i] ? missing++ : added++;
        // KiCad plots the lands that a backdrill removes, 1.2 mm on the bottom and 0.5 mm on In2; Waffle leaves them out.
        const removed = {"In2.Cu": Math.PI * .25 ** 2, "B.Cu": Math.PI * .6 ** 2}[layer] ?? 0;
        assert.ok(Math.abs(missing * px * px - removed) < .1 && added * px * px < .1, layer + " as KiCad plots it: missing " + missing * px * px + " mm², added " + added * px * px + " mm²");
      }
    } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  }
  console.log("PASS KiCad lands, openings, custom pads, stacks, vias, zone cutouts and zones off copper" + (process.env.KICAD_CLI ? ", as KiCad plots them" : ""));
}

// ------------------------------------------------------------------ 5d. smaller board records, and what the report names
{
  const layers = '(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))';
  const read = (version, body, setup = "") => {
    const rows = [], [result] = I.readSet([file("small.kicad_pcb", `(kicad_pcb (version ${version}) (general (thickness 1.6)) ${layers} (setup (pad_to_mask_clearance 0) ${setup}) ${body})`)],
      {fidelity: {add: (kind, status, source, reason) => rows.push({kind, status, reason}), track: (kind, status, source, target, reason) => rows.push({kind, status, reason}), produced() {}, note() {}}});
    return {doc: result.documents[0], library: result.library, rows};
  };
  const nets = doc => doc.items.filter(i => i.kind === "track").map(i => i.net);
  const box5 = "(xy 0 0) (xy 5 0) (xy 5 5) (xy 0 5)";
  // A file with a net table names nets by number; one without names them outright, and a net can be called 5.
  const track = net => `(segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net ${net}))`;
  assert.deepEqual(nets(read(20240108, '(net 0 "") (net 5 "VCC")' + track(5)).doc), ["VCC"]);
  assert.deepEqual(nets(read(20260206, track('"5"') + track('"VCC"')).doc), ["5", "VCC"]);
  // Before KiCad 9 the plot settings open every via, or none.
  const via = '(via (at 1 1) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu"))', tent = (version, setup) => read(version, via, setup).doc.items.find(i => i.kind === "via").tent;
  assert.deepEqual([tent(20240108, "(pcbplotparams (viasonmask true))"), tent(20240108, "(pcbplotparams (viasonmask false))")], [{top: false, bottom: false}, undefined], "an unset opening is a tented via");
  const settings = read(20260206, via, "(tenting (front no) (back yes)) (filling no) (aux_axis_origin 1 1)");
  assert.deepEqual(settings.rows.filter(r => r.kind === "board-setting").map(r => r.status), ["kept", "kept", "kept", "dropped"], "the via settings that are applied are not reported as lost");
  // An unplated hole has copper on the layers its pad names alone; a side without has the pad's mask opening still.
  const padsAt = (body, layers) => read(20240108, `(footprint "T:H" (layer "F.Cu") (at 5 5) (property "Reference" "H1" (at 0 0) (layer "F.SilkS")) ${body})`).library[0].footprint.pads;
  const land = (p, layer) => { const g = WaffleResolvedLand.film(p, layer, ["Top", "Bottom"]); return g ? [g.w, g.h] : null; };
  const [oneSided, backMask, ...none] = padsAt('(pad "" np_thru_hole rect (at 0 0) (size 2 1.6) (drill 0.6) (layers "F.Cu" "*.Mask") (solder_mask_margin 0.1))');
  assert.deepEqual([land(oneSided, "Top"), land(oneSided, "Bottom"), none.length], [[2, 1.6], null, 0]);
  assert.deepEqual([backMask.layer, backMask.w, backMask.h, backMask.number], ["Bottom mask", 2.2, 1.8, ""]);
  for (const pad of ['(size 2 2) (drill 0.6) (layers "*.Cu" "*.Mask")', '(size 0.6 0.6) (drill 0.6) (layers "F.Cu" "*.Mask")'])
    assert.deepEqual(padsAt(`(pad "" np_thru_hole circle (at 0 0) ${pad})`).map(p => p.padStack), [undefined], pad);
  // A land no wider than its hole is copper too, where it is longer than the hole or the hole is plated.
  const lands = (type, size, drill) => { const [p] = padsAt(`(pad "" ${type} oval (at 0 0) (size ${size}) (drill ${drill}) (layers "F.Cu" "*.Mask"))`); return ["Top", "Bottom"].map(l => land(p, l)); };
  assert.deepEqual([lands("np_thru_hole", "3 1", "oval 2 1"), lands("np_thru_hole", "1 3", "1"), lands("np_thru_hole", "2 1", "oval 2 1"), lands("thru_hole", "3 0.8", "1")],
    [[[3, 1], [2, 1]], [[1, 3], [1, 1]], [null, null], [[3, .8], [3, .8]]], "beside an unplated hole's own size, which is drilled away");
  // The pieces of a drilled custom pad take no paste.
  const pieces = padsAt('(pad "2" thru_hole custom (at 0 0) (size 1.4 1.4) (drill 0.8) (layers "*.Cu" "*.Mask") (options (anchor circle)) (primitives (gr_poly (pts (xy 1.5 -0.5) (xy 2.5 -0.5) (xy 2.5 0.5) (xy 1.5 0.5)) (width 0) (fill yes))))').slice(1);
  assert.deepEqual(pieces.map(p => [p.layer, p.noPaste, p.pasteExpansion]), [["Top", true, -.5], ["Bottom", true, -.5]]);
  // A text, field or footprint name that reads as one of KiCad's marks is no mark.
  const words = read(20240108, `(footprint "placed" (layer "F.Cu") (at 5 5) (property "Reference" "unlocked" (at 0 0) (layer "F.SilkS")) (property "unlocked" "A" (at 0 1) (layer "F.SilkS"))
    (fp_text user "locked" (at 0 2) (layer "F.SilkS")) (fp_text user "unlocked" (at 0 3) (layer "F.SilkS")) (fp_text user "B" (at 0 4 unlocked) (layer "F.SilkS")) (pad "locked" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))) (gr_text "locked" (at 9 9) (layer "F.SilkS"))`);
  assert.deepEqual(words.library[0].footprint.shapes.filter(s => s.text).map(s => [s.text, s.upright]), [["A", undefined], ["locked", undefined], ["unlocked", undefined], ["B", false]]);
  assert.equal(words.doc.items.find(i => i.kind === "part").boardLabels[0].upright, true);
  assert.ok(words.doc.items.every(i => !i.locked) && !/lock|placed mark/i.test(JSON.stringify([words.doc.notes, words.rows.map(r => r.reason)])), "none of them is a lock");
  // A filled drawing's mask opening is inset by a negative margin, past its stroke; what offsetPoly cannot inset is reported.
  const opened = (shape, margin = -.1) => {
    const r = read(20240108, `(gr_poly (pts ${shape}) (stroke (width 0.1) (type solid)) (fill yes) (layers "F.Cu" "F.Mask") (solder_mask_margin ${margin}))`), mask = r.doc.items.find(i => i.layer === "Top mask");
    return {mask, row: r.rows.find(x => x.kind === "graphic")};
  };
  const square = opened("(xy 0 0) (xy 2 0) (xy 2 2) (xy 0 2)");
  assert.deepEqual([square.mask.points, square.mask.width, square.row.status], [[[.05, .05], [1.95, .05], [1.95, 1.95], [.05, 1.95], [.05, .05]], 0, "kept"]);
  assert.equal(opened("(xy 0 0) (xy 2 0) (xy 2 0.08) (xy 0 0.08)").mask, undefined, "a margin that takes the whole shape leaves no opening");
  const neck = opened("(xy 0 0) (xy 1 0) (xy 1 0.96) (xy 2 0.96) (xy 2 1.04) (xy 1 1.04) (xy 1 2) (xy 0 2)");
  assert.ok(neck.row.status === "approximated" && /mask opening is larger/.test(neck.row.reason), JSON.stringify(neck.row));
  const disc = read(20240108, `(footprint "T:D" (layer "F.Cu") (at 5 5) (property "Reference" "D1" (at 0 0) (layer "F.SilkS")) (fp_circle (center 0 0) (end 1 0) (stroke (width 0) (type solid)) (fill yes) (layers "F.Cu" "F.Mask") (solder_mask_margin -0.1)))`).library[0].footprint.shapes;
  assert.deepEqual(disc.map(s => [s.layer, s.r]), [["Top", 1], ["Top mask", .9]]);
  // How a pad joins a zone: its own zone_connect, else its footprint's, else the zone's setting. Each pour names the
  // pads that differ from its own style, by place where pads of one number differ among themselves.
  const zone = (connect, z = "") => `(zone (net 1) (net_name "GND") (layer "F.Cu") (connect_pads ${connect} (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
    (polygon (pts (xy 0 0) (xy 30 0) (xy 30 9) (xy 0 9))) ${z})`;
  const lead = (number, type, x, more = "") => `(pad "${number}" ${type} rect (at ${x} 0) (size 1 1) ${type === "smd" ? '(layers "F.Cu")' : '(drill 0.5) (layers "*.Cu")'} (net 1 "GND") ${more})`;
  const placed = (ref, x, body, more = "") => `(footprint "T:${ref}" (layer "F.Cu") (at ${x} 5) ${more} (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS")) ${body})`;
  const joins = (connect, z) => {
    const r = read(20240108, '(net 0 "") (net 1 "GND")' + placed("U1", 3, lead(1, "smd", 0) + lead(2, "thru_hole", 2) + lead("", "smd", 4)) +
      placed("U2", 12, lead(1, "smd", 0) + lead(2, "smd", 2, "(zone_connect 0)") + lead(3, "thru_hole", 4, "(zone_connect 3)") + lead(4, "smd", 6, "(zone_connect 3)"), "(zone_connect 1)") +
      placed("U3", 22, lead(5, "smd", 0) + lead(5, "smd", 2, "(zone_connect 0)")) + placed("U4", 27, '(pad "1" smd rect (at 0 0) (size 1 1) (layers "B.Cu") (net 1 "GND") (zone_connect 2))') + zone(connect, z));
    const refs = new Map(r.doc.items.filter(i => i.kind === "part").map(i => [i.id, i.ref])), pour = r.doc.items.find(i => i.kind === "polygon");
    return {...r, pour, named: Object.fromEntries(Object.entries(pour.connectOverrides || {}).map(([k, v]) => [refs.get(k.split(":")[0]) + ":" + k.split(":")[1], v]))};
  };
  const partly = joins("thru_hole_only");
  assert.deepEqual([partly.pour.connectStyle, partly.named], ["relief", {"U1:1": "direct", "U1:#2": "direct", "U2:2": "none", "U2:4": "direct", "U3:#0": "direct", "U3:#1": "none"}]);
  assert.deepEqual(joins("").named, {"U2:2": "none", "U2:4": "direct", "U3:#1": "none"});
  assert.deepEqual(joins("yes").named, {"U2:1": "relief", "U2:2": "none", "U2:3": "relief", "U3:#1": "none"});
  assert.deepEqual(joins("no").named, {"U2:1": "relief", "U2:3": "relief", "U2:4": "direct"});
  assert.ok(partly.rows.every(r => r.kind === "part" || !/connect|reliefs/i.test(r.reason || "")) && partly.doc.notes.some(n => /without a zone.*\(U4 pad 1\)/.test(n)), partly.doc.notes.join("\n"));
  const filled = joins("thru_hole_only", '(filled_polygon (layer "F.Cu") (pts (xy 0 0) (xy 30 0) (xy 30 9) (xy 0 9)))');
  const filledProject = projectOf([{documents: [filled.doc], library: filled.library}]);
  assert.ok(WafflePCBPours.matchesSignature(filled.doc, new Map(filled.library.map(d => [d.id, d])), filledProject), "the stored fill is of the board with its pad settings");
  // One pad number, two nets: the placement holds one, and the report names the pad.
  const shared = read(20240108, `(net 0 "") (net 1 "A") (net 2 "B") (footprint "T:X" (layer "F.Cu") (at 5 5) (property "Reference" "X1" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A")) (pad "1" smd rect (at 2 0) (size 1 1) (layers "F.Cu") (net 2 "B")))`);
  assert.ok(shared.doc.notes.some(n => /different nets.*X1 pad 1/.test(n)), shared.doc.notes.join("\n"));
  const field = read(20240108, `(footprint "T:K" (layer "F.Cu") (at 5 5) (property "Reference" "K1" (at 0 0) (layer "F.SilkS" knockout) (effects (font (size 1 1) (thickness 0.15)))))`);
  assert.equal(JSON.stringify([field.doc.items, field.library]).match(/"inverted":true/g)?.length, 1, "a knockout designator");
  // Back to KiCad: a user layer past the ninth is declared, and a via connect style KiCad lacks is named.
  const back = read(20240108, '(gr_line (start 0 0) (end 5 0) (stroke (width 0.2) (type solid)) (layer "User.12"))' + `(zone (net 0) (net_name "") (layer "F.Cu") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.25) (fill yes) (polygon (pts ${box5})))`);
  const written = pour => { const doc = {...back.doc, items: back.doc.items.map(i => i.kind === "polygon" ? {...i, ...pour} : i)}; return WaffleKiCad.exportBoard({...projectOf([{documents: [doc], library: []}]), documents: [doc]}, doc.id); };
  assert.match(written({}).content, /\(\d+ "User\.12" user\)/);
  assert.deepEqual([{}, {viaConnectStyle: "relief"}].map(p => written(p).diagnostics.some(n => /another via connect style was not transferred/.test(n))), [false, true]);
  const reasons = rows => rows.map(r => r.kind + ": " + (r.reason || "")).join("\n");
  assert.match(reasons(read(20250114, `(zone (net 0) (net_name "") (layer "F.Cu") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
    (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour allowed) (footprints allowed)) (placement (enabled yes) (sheetname "/power/")) (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`).rows), /placement link is not kept \(sheetname \/power\/\)/);
  assert.match(reasons(read(20260206, '(gr_rect (start 0 0) (end 5 5) (stroke (width 0.1) (type solid)) (fill hatch) (layer "F.SilkS"))').rows), /hatched fill is left out/);
  console.log("PASS KiCad net names, via openings of older boards, shared pad numbers and reported losses");
}

// ------------------------------------------------------------------ 6. damaged, oversized and unusual files (all formats)
// Small files live in tests/fixtures/import/review; large ones are generated here.
{
  require("../../app/packages/import-export-eagle-easyeda/import-eagle.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda-log.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda.js"); require("../../app/packages/import-export-eagle-easyeda/import-easyeda-pro.js");
  for (const f of ["io", "altium-rules", "pcb-pours", "sch-import", "pcb-import", "rooms", "multichannel"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
  const rv = n => path.join(__dirname, "../fixtures/import/review", n);
  const bin = n => new Uint8Array(fs.readFileSync(rv(n)));
  const txt = n => fs.readFileSync(rv(n), "utf8");
  const timed = (what, fn, limit = 4000) => { const t0 = Date.now(); const r = fn(); assert.ok(Date.now() - t0 < limit, what + " took " + (Date.now() - t0) + " ms"); return r; };
  const valid = rs => { const p = projectOf(rs); A.validate(p); return p; };

  // geometry amplification: an import-wide point budget, clean errors.
  const eagleWires = Array.from({length: 20000}, (_, i) => '<wire x1="' + i + '" y1="0" x2="' + i + '" y2="1" width="0.1" layer="21" curve="359.9"/>').join("");
  timed("Eagle curve amplification", () => assert.throws(() => I.read("amp.brd", enc.encode('<?xml version="1.0"?><eagle><drawing><board><plain>' + eagleWires + "</plain></board></drawing></eagle>")), /more geometry/));
  const kicadArcs = Array.from({length: 30000}, (_, i) => '(gr_arc (start ' + i + ' 0) (mid ' + (i + 4e5) + ' 4e5) (end ' + i + ' 8e5) (stroke (width 0.1)) (layer "F.SilkS"))').join("\n");
  timed("KiCad arc amplification", () => assert.throws(() => I.read("amp.kicad_pcb", enc.encode('(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (37 "F.SilkS" user))\n' + kicadArcs + ")")), /more geometry/));

  // Eagle MR90 / MR270: rotate, then mirror. Pads and pins land where Eagle draws them,
  // and net wires that end on the true pin positions connect.
  {
    const [b] = I.readSet([{name: "eagle-mr90.brd", bytes: bin("eagle-mr90.brd")}]), defs = new Map(b.library.map(d => [d.id, d]));
    const pad1 = ref => { const p = b.documents[0].items.find(i => i.ref === ref); return A.pins(p, defs.get(p.def), "pcb").find(q => q.number === "1").at; };
    assert.ok(nearP(pad1("U1"), [10, -11]) && nearP(pad1("U2"), [10, -11]) && nearP(pad1("U3"), [10, -9]), "MR90/MR270 element pads");
    const sch = txt("eagle-mr90.sch").replace('<instance part="R2" gate="G$1" x="50.8" y="50.8" rot="MR90"/>',
      '<instance part="R2" gate="G$1" x="50.8" y="50.8" rot="MR90"/><instance part="R3" gate="G$1" x="80" y="50.8" rot="MR270"/>')
      .replace('<part name="R2" library="l" deviceset="D" device=""/>', '<part name="R2" library="l" deviceset="D" device=""/><part name="R3" library="l" deviceset="D" device=""/>')
      .replace("</instances></sheet>", '</instances><nets><net name="A2"><segment><pinref part="R2" gate="G$1" pin="A"/><wire x1="50.8" y1="55.88" x2="60" y2="55.88" width="0.15" layer="91"/></segment></net>' +
        '<net name="A3"><segment><pinref part="R3" gate="G$1" pin="A"/><wire x1="80" y1="45.72" x2="90" y2="45.72" width="0.15" layer="91"/></segment></net></nets></sheet>');
    const [s] = I.readSet([{name: "mr.sch", bytes: enc.encode(sch)}]), sd = new Map(s.library.map(d => [d.id, d])), doc = s.documents[0];
    const pinA = ref => { const p = doc.items.find(i => i.ref === ref); return A.pins(p, sd.get(p.def), "schematic").find(q => q.name === "A").at; };
    assert.ok(nearP(pinA("R2"), [50.8, -55.88]) && nearP(pinA("R3"), [80, -45.72]), "MR90/MR270 instance pins");
    const c = A.connectivity(doc, sd);
    assert.equal(c.byPin.get(doc.items.find(i => i.ref === "R2").id + "/1"), "A2");
    assert.equal(c.byPin.get(doc.items.find(i => i.ref === "R3").id + "/1"), "A3");
  }

  // a sheet used twice imports as two channels of one child sheet.
  {
    const files = ["root.kicad_sch", "child.kicad_sch"].map(n => ({name: n, bytes: bin("kicad-multi/" + n)}));
    const fpUuid = "e0000000-0000-4000-8000-0000000000r3";
    const board = '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "")' +
      ["s1", "s2"].map((s, k) => ' (footprint "x:R" (layer "F.Cu") (at ' + (10 * k) + ' 0) (property "Reference" "R' + (3 + k) + '" (at 0 0)) (path "/b0000000-0000-4000-8000-0000000000' + s + '/' + fpUuid + '")' +
        ' (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))').join("") + ")";
    const rs = I.readSet([...files, file("multi.kicad_pcb", board)]), p = valid(rs);
    const root = p.documents.find(d => d.sourceName === "root.kicad_sch"), child = p.documents.find(d => d.sourceName === "child.kicad_sch");
    const syms = root.items.filter(i => i.kind === "sheetsymbol");
    assert.deepEqual(syms.map(x => x.sheet), [child.id, child.id]);
    const r = child.items.find(i => i.kind === "part");
    assert.deepEqual(Object.values(r.instanceRefs).sort(), ["R3", "R4"]);
    assert.deepEqual(Object.keys(r.instanceRefs).sort(), syms.map(x => x.id).sort());
    const fps = p.documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "part");
    assert.deepEqual(fps.map(f => f.link).sort(), syms.map(x => r.link + "@" + root.id + "/" + x.id).sort());
    assert.ok(fps.every(f => f.sourceLink === r.link && f.channel === f.link.split("@")[1]));
    assert.ok(root.notes.some(n => /used more than once.*channels/.test(n)));
    const ch = WaffleMultichannel.channels(p);
    assert.equal(ch.length, 2); assert.deepEqual(ch.map(c => c.id).sort(), fps.map(f => f.channel).sort());
  }

  // one bad value skips that object, not the import; Altium results are scrubbed too.
  for (const n of ["kicad-width-huge.kicad_pcb", "kicad-width-negative.kicad_pcb", "m01988-demo-eagle.brd", "m01313-demo-eagle.sch", "eagle-smd-zero.brd", "eagle-textsize-huge.brd", "eagle-bad-charref.brd"])
    valid(I.readSet([{name: n, bytes: bin(n)}]));
  valid(I.readSet([{name: "altium-ascii-1e308.SchDoc", bytes: bin("altium-ascii-1e308.SchDoc")}]));
  // A mask, paste or land value that is no usable number is left out, with a note: the pad stays, in every format.
  {
    const kicad = pad => [{name: "a.kicad_pcb", bytes: enc.encode('(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "") (footprint "R" (layer "F.Cu") (at 5 5) ' +
      '(property "Reference" "R1" (at 0 0 0) (layer "F.SilkS")) (pad "1" thru_hole circle (at 0 0) (size 1 1) (drill ' + pad + ')) )')}];
    const altium = row => [{name: "a.PcbDoc", bytes: enc.encode("|RECORD=Board|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm\r\n" +
      "|RECORD=Pad|X=5mm|Y=5mm|LAYER=MULTILAYER|HOLESIZE=0.4mm|XSIZE=1mm|YSIZE=1mm|SHAPE=ROUND" + row)}];
    const full = v => "|PADMODE=2|XSTACK0=1mm|YSTACK0=1mm|XSTACK1=" + v + "mm|YSTACK1=" + v + "mm|XSTACK31=1mm|YSTACK31=1mm";
    const tmb = "|PADMODE=1|TOPXSIZE=1mm|TOPYSIZE=1mm|MIDXSIZE=1e999mm|MIDYSIZE=1e999mm|BOTXSIZE=1mm|BOTYSIZE=1mm";
    const easy = [{name: "demo-easyeda-pcb.json", bytes: enc.encode(new TextDecoder().decode(bin("../demo-easyeda-pcb.json"))
      .replace(/PAD~[^"#]*/g, m => { const f = m.split("~"); f[17] = f[18] = "1e308"; return f.join("~"); }))}];
    const line = v => kicad('0.5) (layers "*.Cu" "*.Mask")) (fp_line (start 0 0) (end 2 0) (stroke (width 0.2) (type solid)) (layers "F.Cu" "F.Mask") (solder_mask_margin ' + v + ')');
    const lineOf = r => r.library[0].footprint.shapes.find(q => q.kind === "line" || q.points);
    assert.equal(lineOf(I.readSet(line("0.1"))[0]).maskExpansion, .1);
    assert.equal(lineOf(I.readSet(line("1e308"))[0]).maskExpansion, undefined);
    for (const [files, n] of [[line("1e308"), 1], [kicad('0.5 (offset 1e308 0)) (layers "*.Cu" "*.Mask")'), 3], [kicad('0.5) (layers "*.Cu" "*.Mask") (padstack (mode front_inner_back) (layer "Inner" (shape circle) (size 1 1)) (layer "B.Cu" (shape circle) (size 1 1) (offset 1e308 0)))'), 1],
      [altium(full("1e999")), 1], [altium(full("-1e999")), 1], [altium(tmb), 1], [easy, 12]]) {
      const [r] = I.readSet(files); valid([r]);
      assert.ok(r.documents[0].notes.includes(n + (n === 1 ? " mask, paste or land value that is no usable number was" : " mask, paste or land values that are no usable number were") + " left out."), files[0].name + " " + r.documents[0].notes.join(" / "));
      const pads = [...r.documents[0].items, ...r.library.flatMap(d => d.footprint?.pads || [])].filter(p => p.kind === "pad" || p.w > 0);
      assert.ok(pads.length);
      for (const p of pads) for (const land of Object.values(p.padStack || {})) assert.deepEqual([land.w, land.h, land.x ?? 0], [p.w, p.h, 0]);
    }
  }

  // the outline fallback is linear: 20,000 shuffled edges with a gap.
  {
    const n = 20000, pts = Array.from({length: n}, (_, i) => [50 + 40 * Math.cos(2 * Math.PI * i / n), 50 + 40 * Math.sin(2 * Math.PI * i / n)].map(v => v.toFixed(5)));
    const lines = pts.map((p, i) => '(gr_line (start ' + p.join(" ") + ') (end ' + pts[(i + 1) % n].join(" ") + ') (layer "Edge.Cuts"))').slice(1);
    for (let i = lines.length - 1; i > 0; i--) { const j = (i * 7919) % (i + 1); [lines[i], lines[j]] = [lines[j], lines[i]]; }
    timed("20,000 edges", () => I.read("edges.kicad_pcb", enc.encode('(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (44 "Edge.Cuts" user))\n' + lines.join("\n") + ")")), 6000);
  }

  // net-class patterns have a total cost cap.
  {
    const pro = JSON.stringify({net_settings: {classes: [{name: "Default", clearance: .2, track_width: .2, via_drill: .3}, {name: "P", clearance: .3}],
      netclass_patterns: Array.from({length: 1000}, () => ({netclass: "P", pattern: "*a".repeat(60) + "*b"}))}});
    const nets = Array.from({length: 200}, (_, i) => '(net ' + (i + 1) + ' "' + "a".repeat(4000) + i + '")').join(" ");
    const segs = Array.from({length: 200}, (_, i) => '(segment (start 0 ' + i + ') (end 1 ' + i + ') (width 0.2) (layer "F.Cu") (net ' + (i + 1) + '))').join(" ");
    const brd = '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal)) (net 0 "") ' + nets + " " + segs + ")";
    const rs = timed("pattern matching", () => I.readSet([file("w.kicad_pro", pro), file("w.kicad_pcb", brd)]));
    assert.ok(rs[1].documents[0].notes.some(n => /too costly/.test(n)));
  }

  // an archive inside an .epro is refused, never unpacked with fresh limits.
  {
    const u16 = n => [n & 255, n >> 8 & 255], u32 = n => [n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24];
    const stored = (name, data) => {
      const nm = [...enc.encode(name)], local = [...u32(0x04034b50), 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(0), ...u32(data.length), ...u32(data.length), ...u16(nm.length), 0, 0, ...nm, ...data];
      const cd = [...u32(0x02014b50), 20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(0), ...u32(data.length), ...u32(data.length), ...u16(nm.length), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(0), ...nm];
      return Uint8Array.from([...local, ...cd, ...u32(0x06054b50), 0, 0, 0, 0, 1, 0, 1, 0, ...u32(cd.length), ...u32(local.length), 0, 0]);
    };
    const inner = stored("a.json", [...enc.encode('{"head":{"docType":"3"},"canvas":"","shape":[]}')]), outer = stored("a.json", [...inner]);
    assert.throws(() => I.read("nest.epro", outer), /contains another archive/);
    assert.equal(I.read("one.epro", inner).documents.length, 1);
    assert.throws(() => I.read("zip-prealloc.epro", bin("zip-prealloc.epro")), /ZIP bomb|expands beyond|ratio/);
  }

  // missing required values skip the object with a note.
  {
    const [k] = I.readSet([{name: "kicad-segment-no-start.kicad_pcb", bytes: bin("kicad-segment-no-start.kicad_pcb")}]);
    valid([k]); assert.ok(k.notes.some(n => /missing or malformed/.test(n)));
    const [e] = I.readSet([{name: "eagle-element-noname.brd", bytes: bin("eagle-element-noname.brd")}]);
    valid([e]); assert.equal(e.documents[0].items.filter(i => i.kind === "part").length, 1);
    for (const bad of ['(kicad_sch (version 20231120) (junction) (no_connect) (wire (pts)) (label "x") (bus_entry) (sheet (at 1 1)))',
      '(kicad_pcb (version 20240108) (arc (start 0 0) (end 1 1) (width 0.1) (layer "F.Cu")) (via) (gr_text "t") (zone (polygon)))'])
      valid(I.readSet([file(bad.startsWith("(kicad_sch") ? "m.kicad_sch" : "m.kicad_pcb", bad)]));
  }

  // damaged Altium compound files give a readable error.
  assert.throws(() => I.readSet([{name: "altium-cfb-recursion.PcbDoc", bytes: bin("altium-cfb-recursion.PcbDoc")}]), e => /damaged/.test(e.message) && !/evaluating|stack size/.test(e.message));

  // SQLite .eprj files say what to do.
  assert.throws(() => I.read("easyeda-pro-sqlite.eprj", bin("easyeda-pro-sqlite.eprj")), /SQLite.*not supported.*\.epro/);
  assert.throws(() => I.read("easyeda-pro-sqlite.eprj2", bin("easyeda-pro-sqlite.eprj")), /SQLite.*not supported.*\.epro2/);

  // newer KiCad formats are flagged.
  const future = text => I.read("kicad-future-version.kicad_pcb", enc.encode(text)).notes.filter(n => /newer KiCad \(format 20991231\).*hologram\./.test(n)).length;
  const known = new TextDecoder().decode(bin("kicad-future-version.kicad_pcb"));
  assert.deepEqual([future(known), future(known.replace("(gr_rect", "(hologram (at 1 1))\n(gr_rect"))], [0, 1], "only when a record is not recognised");

  // Unterminated end tag, SVG "Z n" loops, ZIP pre-allocation, prototype keys.
  timed("unclosed end tag", () => assert.throws(() => I.read("eagle-unclosed-endtag.brd", bin("eagle-unclosed-endtag.brd")), /Malformed|truncated/));
  for (const n of ["easyeda-svg-z.json", "easyeda-svg-z-pcb.json"]) timed(n, () => valid(I.readSet([{name: n, bytes: bin(n)}])));
  for (const n of ["p-eagle.brd", "p-easy.json"]) { try { I.readSet([{name: n, bytes: bin("proto/" + n)}]); } catch { /* an error is fine; pollution is not */ } }
  try { I.readSet(["p.kicad_pro", "p.kicad_pcb"].map(n => ({name: n, bytes: bin("proto/" + n)}))); } catch { /* as above */ }
  assert.equal(({}).polluted, undefined); assert.equal([].polluted, undefined);
  // KiCad 9: U2 at 30 degrees on B.Cu puts pad 1 at (32.2321, 9.8660).
  {
    const [o] = I.readSet([{name: "kicad9-orient.kicad_pcb", bytes: bin("kicad9-orient.kicad_pcb")}]), od = new Map(o.library.map(d => [d.id, d]));
    const U2 = o.documents[0].items.find(i => i.ref === "U2");
    assert.ok(nearP(A.pins(U2, od.get(U2.def), "pcb").find(q => q.number === "1").at, [32.2321, 9.866]));
  }

  console.log("PASS geometry budgets, damaged records, archives, repeated sheets, pattern cost and unknown KiCad versions");
}

// Issue #874: KiCad remove_unused_layers, keep_end_layers, zone_layer_connections (KiCad 6-7 & 8-10),
// shared footprint splitting, audit reporting, DRC on bare barrels, and stored KiCad copper currency.
{
  const S = WaffleSexpr;
  assert.equal(S.flag(S.parse("(via (remove_unused_layers))"), "remove_unused_layers"), true, "KiCad 6-7 1-element list flag");
  assert.equal(S.flag(S.parse("(via (remove_unused_layers yes))"), "remove_unused_layers"), true, "KiCad 8+ yes flag");
  assert.equal(S.flag(S.parse("(via (remove_unused_layers no))"), "remove_unused_layers"), false, "KiCad 8+ no flag");

  const board = `(kicad_pcb (version 20240108) (generator pcbnew)
    (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 0 "") (net 1 "NET_A") (net 2 "NET_B")
    (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
    (footprint "Conn:Header_1x02" (layer "F.Cu") (at 10 10)
      (property "Reference" "J1" (at 0 -2) (layer "F.SilkS"))
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (zone_layer_connections "In2.Cu") (net 1 "NET_A"))
      (pad "2" thru_hole circle (at 2.54 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "NET_A")))
    (footprint "Conn:Header_1x02" (layer "F.Cu") (at 25 10)
      (property "Reference" "J2" (at 0 -2) (layer "F.SilkS"))
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "NET_A"))
      (pad "2" thru_hole circle (at 2.54 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "NET_A")))
    (footprint "Conn:Header_1x02" (layer "F.Cu") (at 25 5)
      (property "Reference" "J3" (at 0 -2) (layer "F.SilkS"))
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "NET_A"))
      (pad "2" thru_hole circle (at 2.54 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "NET_A")))
    (via (at 10 18) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)
      (remove_unused_layers yes) (keep_end_layers yes) (zone_layer_connections "In2.Cu"))
    (via (at 16 18) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)
      (remove_unused_layers) (keep_end_layers))
    (via (at 20 18) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)
      (remove_unused_layers yes) (keep_end_layers no))
    (via (at 24 18) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)
      (remove_unused_layers))
    (via blind (at 30 18) (size 0.6) (drill 0.2) (layers "F.Cu" "In2.Cu") (net 1)
      (remove_unused_layers yes) (keep_end_layers yes))
    (segment (start 16 18) (end 16 22) (width 0.2) (layer "In2.Cu") (net 1))
    (segment (start 20 18) (end 20 22) (width 0.2) (layer "In2.Cu") (net 1))
    (segment (start 20 18) (end 20 22) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 25 10) (end 25 14) (width 0.2) (layer "In1.Cu") (net 1))
    (segment (start 25 5) (end 25 8) (width 0.2) (layer "In1.Cu") (net 1))
    (segment (start 6 10.75) (end 14 10.75) (width 0.2) (layer "In1.Cu") (net 2))
    (segment (start 6 18.55) (end 14 18.55) (width 0.2) (layer "In1.Cu") (net 2))
    (zone (net 1) (net_name "NET_A") (layer "In2.Cu") (hatch edge 0.5)
      (connect_pads (clearance 0.2)) (min_thickness 0.2) (filled_areas_thickness no)
      (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
      (polygon (pts (xy 22 15) (xy 28 15) (xy 28 22) (xy 22 22)))
      (filled_polygon (layer "In2.Cu") (pts (xy 22.5 15.5) (xy 27.5 15.5) (xy 27.5 21.5) (xy 22.5 21.5)))))`;

  const auditRows = [];
  const audit = {
    add(kind, status, source, reason) { auditRows.push({kind, status, source, reason}); },
    track(kind, status, source, target, reason) { auditRows.push({kind, status, source, target, reason}); },
    produced() {}
  };
  const parsed = WaffleKiCadImport.readBoard("unused-874.kicad_pcb", board, audit);
  const doc = parsed.documents[0], defs = new Map(parsed.library.map(d => [d.id, d]));
  const vias = doc.items.filter(i => i.kind === "via");
  const byX = x => vias.find(v => Math.abs(v.x - x) < 1e-6);
  const viaRow = (v, l) => v.padStack?.[l]?.diameter;

  // V1 (x=10): KiCad 8+ syntax, keep_end_layers yes, zone_layer_connections In2.Cu -> In1.Cu removed.
  const v1 = byX(10);
  assert.equal(v1.stackMode, "full");
  assert.deepEqual(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => viaRow(v1, l)), [0.8, 0, 0.8, 0.8]);

  // V2 (x=16): KiCad 6-7 1-element list syntax, track connects on In2.Cu -> In1.Cu removed, In2.Cu kept.
  const v2 = byX(16);
  assert.equal(v2.stackMode, "full");
  assert.deepEqual(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => viaRow(v2, l)), [0.8, 0, 0.8, 0.8]);

  // V3 (x=20): keep_end_layers no, tracks on In2.Cu & B.Cu -> Top & In1.Cu removed.
  const v3 = byX(20);
  assert.equal(v3.stackMode, "full");
  assert.deepEqual(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => viaRow(v3, l)), [0, 0, 0.8, 0.8]);

  // V4 (x=24): KiCad 6-7 bare (remove_unused_layers), no zone_layer_connections, inside In2.Cu stored fill -> only In2.Cu kept.
  const v4 = byX(24);
  assert.equal(v4.stackMode, "full");
  assert.deepEqual(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => viaRow(v4, l)), [0, 0, 0.8, 0]);

  // Blind via (x=30): spans Top..Inner 2, keep_end_layers yes -> only span layers in padStack, Inner 1 removed.
  const vb = byX(30);
  assert.equal(vb.stackMode, "full");
  assert.deepEqual(Object.keys(vb.padStack), ["Top", "Inner 1", "Inner 2"]);
  assert.deepEqual(["Top", "Inner 1", "Inner 2"].map(l => viaRow(vb, l)), [0.6, 0, 0.6]);

  // Shared footprint definitions: J1 (In2.Cu kept) vs J2 (In1.Cu kept) must split; J3 matches J2 and shares its def.
  const partOf = ref => doc.items.find(i => i.kind === "part" && i.ref === ref);
  const j1 = partOf("J1"), j2 = partOf("J2"), j3 = partOf("J3");
  assert.notEqual(j1.def, j2.def, "placements with differing unused-layer stacks split definitions");
  assert.equal(j2.def, j3.def, "placements with identical unused-layer stacks still share one definition");
  const padWidths = (part, num) => {
    const p = defs.get(part.def).footprint.pads.find(x => x.number === num);
    return ["Top", "Inner 1", "Inner 2", "Bottom"].map(l => p.padStack?.[l]?.w);
  };
  assert.deepEqual(padWidths(j1, "1"), [1.6, 0, 1.6, 1.6], "J1 pad 1 keeps In2.Cu and drops In1.Cu");
  assert.deepEqual(padWidths(j2, "1"), [1.6, 1.6, 0, 1.6], "J2 pad 1 keeps In1.Cu (track) and drops In2.Cu");
  assert.deepEqual(padWidths(j1, "2"), [1.6, 0, 0, 1.6], "J1 pad 2 drops both inner layers");

  // Audit: all vias and pads with remove_unused_layers / keep_end_layers / zone_layer_connections are kept (not approximated or dropped).
  assert.equal(auditRows.filter(r => r.kind === "pad-field").length, 0, "no dropped pad-field rows for unused-layer flags");
  assert.ok(auditRows.filter(r => r.kind === "via").every(r => r.status === "kept"), "all vias audited as kept");
  assert.ok(auditRows.filter(r => r.kind === "pad").every(r => r.status === "kept"), "all pads audited as kept");

  // Stored KiCad copper currency: regions tagged source: "kicad" stay current across adopt() even with bare barrels.
  assert.equal(doc.pcbDrawing.pours.length, 1);
  assert.equal(doc.pcbDrawing.pours[0].source, "kicad", "imported KiCad stored pour carries source: kicad");
  const proj = {name: "Unused874", documents: [doc], library: parsed.library,
    rules: WaffleRules.migrate({format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: 0.2, trackWidth: 0.2, viaDrill: 0.2, holeClearance: 0.25}, nets: {}})};
  WafflePCBPours.keepSigned([doc], proj.library, () => {}, proj);
  WafflePolygonPour.adopt(doc, defs, {project: proj});
  const copperStatus = WafflePolygonPour.inspectCopper(doc, defs, {project: proj});
  assert.equal(copperStatus.state, "current", "stored KiCad copper stays current with bare barrels");
  assert.equal(doc.pcbDrawing.pours[0].source, "kicad", "adopt preserves source: kicad");

  // DRC: 0 false clearance/short violations on Inner 1 where lands were removed, 1 real hole-clearance violation near bare barrel.
  const clearRule = proj.rules.list.find(r => r.type === "clearance");
  clearRule.gap = 0.20;
  clearRule.objects = Object.fromEntries(WaffleRules.clearanceKinds.filter(k => k.key !== "hole").map(k => [WaffleRules.clearanceKey(k.key, "hole"), 0.25]));
  const drcClean = WaffleRules.check(doc, defs, proj.rules, {project: proj}).issues.filter(v => v.rule === "clearance" || v.rule === "short");
  assert.deepEqual(drcClean, [], "no false violations against removed inner lands");
  doc.items.push({id: "close-track", kind: "track", layer: "Inner 1", width: 0.2, net: "NET_B", points: [[9, 18.3], [11, 18.3]]});
  const drcBare = WaffleRules.check(doc, defs, proj.rules, {project: proj}).issues.filter(v => v.rule === "clearance" || v.rule === "short");
  assert.equal(drcBare.length, 1, "track 0.05 mm from V1 bare 0.3 mm barrel flags 1 real hole clearance violation");
  assert.equal(drcBare[0].rule, "clearance");

  console.log("PASS KiCad unused-layer removal (KiCad 6-10), shared footprint splitting, audit, DRC, and stored copper currency");
}

// Round 1 review regressions: adjacent removable vias/pads, NPTH holeOnly, and hollow fp_circle rings.
{
  const board = `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal))
    (net 0 "") (net 1 "GND")
    (via (at 10 10) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (remove_unused_layers yes) (keep_end_layers yes))
    (via (at 10.7 10) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (remove_unused_layers yes) (keep_end_layers yes))
    (via (at 20 10) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (remove_unused_layers yes) (keep_end_layers yes))
    (footprint "Conn:Pin" (layer "F.Cu") (at 20.9 10)
      (property "Reference" "J1" (at 0 -2) (layer "F.SilkS"))
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (keep_end_layers yes) (net 1 "GND")))
    (via (at 30 10) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (remove_unused_layers yes) (keep_end_layers yes))
    (footprint "MH:M3" (layer "F.Cu") (at 31.5 10)
      (property "Reference" "H1" (at 0 -3) (layer "F.SilkS"))
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask")))
    (footprint "Guard:Ring" (layer "F.Cu") (at 10 25)
      (property "Reference" "U1" (at 0 -5) (layer "F.SilkS"))
      (fp_circle (center 0 0) (end 4 0) (stroke (width 0.1) (type solid)) (fill none) (layer "In1.Cu"))
      (pad "1" thru_hole circle (at 0 0) (size 1.2 1.2) (drill 0.4) (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (keep_end_layers yes) (net 1 "GND"))
      (pad "2" thru_hole circle (at 4 0) (size 1.2 1.2) (drill 0.4) (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (keep_end_layers yes) (net 1 "GND"))))`;
  const parsed = WaffleKiCadImport.readBoard("unused-874-edge.kicad_pcb", board);
  const doc = parsed.documents[0], defs = new Map(parsed.library.map(d => [d.id, d]));
  const viaAt = x => doc.items.find(i => i.kind === "via" && Math.abs(i.x - x) < 1e-6);
  const layers = ["Top", "Inner 1", "Inner 2", "Bottom"];
  const viaDims = x => layers.map(l => viaAt(x).padStack?.[l]?.diameter);
  assert.deepEqual(viaDims(10), [0.8, 0, 0, 0.8], "adjacent removable via A drops inner lands");
  assert.deepEqual(viaDims(10.7), [0.8, 0, 0, 0.8], "adjacent removable via B drops inner lands");
  assert.deepEqual(viaDims(20), [0.8, 0, 0, 0.8], "removable via beside removable pad drops inner lands");
  const j1 = doc.items.find(i => i.kind === "part" && i.ref === "J1");
  const j1p1 = defs.get(j1.def).footprint.pads[0];
  assert.deepEqual(layers.map(l => j1p1.padStack?.[l]?.w), [1.6, 0, 0, 1.6], "removable pad beside removable via drops inner lands");
  assert.deepEqual(viaDims(30), [0.8, 0, 0, 0.8], "netless via beside NPTH mounting hole drops inner lands");
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const [u1p1, u1p2] = defs.get(u1.def).footprint.pads;
  assert.deepEqual(layers.map(l => u1p1.padStack?.[l]?.w), [1.2, 0, 0, 1.2], "pad at centre of hollow fp_circle ring drops In1.Cu");
  assert.deepEqual(layers.map(l => u1p2.padStack?.[l]?.w), [1.2, 1.2, 0, 1.2], "pad touching hollow fp_circle ring keeps In1.Cu");
  console.log("PASS KiCad unused-layer edge cases: adjacent removable lands, NPTH holes, hollow fp_circle rings");
}
// What a library symbol in a sheet says besides its drawing: search words and footprint filters are kept on the
// definition and written back; a field the placed symbol does not have, and a label's own fields, are reported.
{
  const text = fs.readFileSync(path.join(__dirname, "../fixtures/census/kicad/census.kicad_sch"), "utf8");
  const dropped = [], add = (kind, status, source, reason) => { if (kind === "component-field" && status === "dropped") dropped.push(reason); };
  const [result] = I.readSet([file("census.kicad_sch", text)], {fidelity: {add, track() {}, produced() {}, note() {}}}), doc = result.documents[0];
  const defOf = ref => result.library.find(d => d.id === doc.items.find(i => i.ref === ref).def);
  assert.deepEqual(defOf("FL1").parameters, {DATASHEET: "https://example.com/filter.pdf", Keywords: "EMI filter", "Footprint filters": "L_* Filter*"});
  assert.deepEqual(defOf("FL2").parameters, {Keywords: "line filter"}, "a copy changed in the sheet has its own");
  assert.deepEqual(dropped.sort(), ["A label keeps its net class and no other field.", "A placed symbol does not have this field of its library symbol.", "A placed symbol does not have this field of its library symbol."]);
  // The lock on the units of a symbol is reported; with one unit there is nothing to lock.
  const locked = fixture("root.kicad_sch").replace(/\(symbol "[^":]*:[^"]*"/g, '$& (property "ki_locked" "" (at 0 0 0))'), at = dropped.length;
  I.readSet([file("root.kicad_sch", locked)], {fidelity: {add, track() {}, produced() {}, note() {}}});
  assert.equal(dropped.slice(at).filter(r => /no lock on the units/.test(r)).length, 1);
  const project = A.project("Fields"); project.documents = result.documents; project.library = result.library;
  const out = WaffleKiCadSchematic.exportSheet(project, doc).content, again = I.readSet([file("again.kicad_sch", out)])[0];
  assert.equal(out.match(/"ki_keywords" "EMI filter"/g)?.length, 1);
  Object.assign(defOf("FL2").parameters, {Keywords: "", KEYWORDS: "other case", "Footprint Filters": "R_*"});
  for (const text of [WaffleKiCadSchematic.exportSheet(project, doc).content, [WaffleKiCadLibraryExport.exportSymLib([defOf("FL2")])].flat().map(f => f.content).join("")]) assert.match(text, /"ki_keywords" "other case"[^]*"ki_fp_filters" "R_\*"/);
  assert.doesNotMatch(out, /"(Keywords|Footprint filters)"/, "not fields of the placed symbol");
  assert.deepEqual(again.library.find(d => d.id === again.documents[0].items.find(i => i.ref === "FL1").def).parameters, defOf("FL1").parameters);
  console.log("PASS KiCad sheet: search words, footprint filters and fields of library symbols; fields of labels");
}
// A drawing on the fabrication layer of the side its part is not on stays on that layer, out and back.
{
  const text = fs.readFileSync(path.join(__dirname, "../fixtures/census/kicad/two-layer.kicad_pcb"), "utf8");
  const fab = read => { const doc = read.documents[0]; return read.library.find(d => d.id === doc.items.find(i => i.ref === "J1").def).footprint.shapes.filter(s => s.kind === "path").map(s => s.layer || s.style); };
  const [read] = I.readSet([file("two-layer.kicad_pcb", text)]), project = A.project("Fab");
  assert.deepEqual(fab(read), ["package", "Mechanical 13"]);
  project.documents = read.documents; project.library = read.library;
  assert.deepEqual(fab(I.readSet([file("again.kicad_pcb", K.exportBoard(project, read.documents[0]).content)])[0]), ["package", "Mechanical 13"]);
  console.log("PASS KiCad fabrication drawing on the other side of its part");
}
