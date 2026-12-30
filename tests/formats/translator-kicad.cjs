"use strict";
// Source decisions from the same readers used by File > Open. An optional argument
// selects the pinned public Corne board, hierarchy and libraries from a local Git cache.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const app = path.join(__dirname, "../../app");
if (!globalThis.WaffleTranslators && fs.existsSync(path.join(app, "translator-worker-modules.js"))) {
  require("../../app/translator-worker-modules.js");
  for (const name of WaffleTranslatorWorkerModules["import-formats"]) {
    if (name === "shared/encoding-crypto/vendor/cfb.min.js") globalThis.CFB = require(require("../support/app-source-paths.cjs").appFileFrom(app, name));
    else require(require("../support/app-source-paths.cjs").appFileFrom(app, name));
  }
  for (const name of ["translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translators"])
    require(require("../support/app-source-paths.cjs").appFileFrom(app, name + ".js"));
}
if (!globalThis.WaffleKiCadImport) for (const name of ["model", "rules", "board-shape","board-shape-sources", "sch-objects", "source-file", "pcb-pours", "sexpr", "import-formats", "import-kicad", "library-import-kicad"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const K = WaffleKiCadImport, L = WaffleLibraryImportKiCad, F = WaffleImportFormats;
const fixed = run => Waffle.withRevisionIds("b".repeat(64), run);
const file = (name, content, relative = name) => ({name, path: relative, bytes: new TextEncoder().encode(content)});
function recorder() {
  const rows = [], outputs = [], notes = [], rejected = new WeakSet();
  function add(kind, status, source, reason, target) {
    assert.ok(["kept", "approximated", "dropped"].includes(status));
    assert.ok(source.file && source.object);
    if (status !== "kept") assert.ok(reason, source.object);
    rows.push({kind, status, source, reason, target});
  }
  return {rows, outputs, notes, add, track: (k, s, ref, obj, why) => add(k, s, ref, why, obj),
    note: message => notes.push(message), reject: target => rejected.add(target), rejected,
    produced: (domain, source, item) => outputs.push({domain, source, item})};
}
function read(files, fidelity, options = {}) {
  return fixed(() => {
    F.resetBudget();
    const results = files.map(f => {
      const api = L.handles(f.name) ? L : K;
      return F.scrub(api.read(f.name, f.bytes, {utf8: F.utf8, fidelity}), fidelity);
    });
    K.link(results, files, {fidelity});
    L.link(results, files, {fidelity, ...options});
    return results;
  });
}
const ofKind = (e, kind) => e.rows.filter(r => r.kind === kind);
const statuses = (e, kind) => ofKind(e, kind).map(r => r.status);
{
  const shapes=["input","output","bidirectional","tri_state","passive","future",null], audit=recorder();
  const nodes=shapes.map((s,n)=>'(global_label "S'+n+'" (at '+n+' 5) (uuid global-'+n+') '+(s?'(shape '+s+')':'')+')');
  read([file("Shapes.kicad_sch","(kicad_sch (version 20250114) "+nodes.join(" ")+")")],audit);
  const rows=ofKind(audit,"offsheet");
  assert.deepEqual(rows.map(r=>r.status),["kept","kept","kept","approximated","approximated","approximated","kept"]);
  assert.ok(rows.every((r,n)=>r.source.file==="Shapes.kicad_sch" && r.source.object.includes("global-"+n)));
  assert.match(rows[3].reason,/bidirectional/);assert.match(rows[4].reason,/outline/);assert.match(rows[5].reason,/unknown/i);
}
const schematic = file("main.kicad_sch", `(kicad_sch (version 20250114)
 (lib_symbols (symbol "X:A" (symbol "A_1_1" (pin input line (at 0 0) (length 1) (name IN) (number 1))
  (bezier (pts (xy 0 0) (xy 1 0) (xy 1 1) (xy 0 1))) (future_art))))
 (symbol (lib_id "X:A") (uuid aaaa) (at 1 1) (property Reference "U1"))
 (symbol (lib_id "X:A") (uuid aaaa) (at 5 5) (property Reference "U1"))
 (symbol (lib_id "Missing") (uuid bbbb)) (future_sheet_feature (uuid dead))
 (sheet (uuid cccc) (at 0 0) (size 10 6) (property "Sheetfile" "child.kicad_sch") (pin Z tri_state (at 0 3)))
 (sheet (uuid cccd) (at 0 0) (size 10 6) (property "Sheetfile" "unselected.kicad_sch"))
 (bus_alias "data" (members "D0")) (wire (pts (xy 1 1) (xy 2 2))))`);
const board = file("main.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
 (setup (pad_to_mask_clearance .05) (pad_to_paste_clearance -.025) (solder_mask_min_width .08))
 (net 1 "VCC") (net 2 "GND") (net 3 "Unused")
 (footprint "S:Pkg" (at 1 2) (layer F.Cu) (uuid face) (pad 1 smd rect (at 1 1) (size 1 1) (layers F.Cu) (net 1 VCC))
  (pad 2 thru_hole oval (at 1 3) (size 3 2) (layers "*.Cu") (drill oval 2 1 (offset .1 0)))
  (pad 3 smd rect (at 3 3) (size 1 1) (layers F.Cu) (teardrops (best_length_ratio .5))) (model "missing.step"))
 (segment (start 1 1) (end 2 2) (width .25) (layer F.Cu) (net 2) (uuid d001))
 (segment (start 2 2) (end 3 3) (width .25) (layer "Unknown") (uuid d002))
 (segment (end 3 3) (width .25) (layer F.Cu) (uuid d003))
 (arc (start 0 0) (mid 1 1) (end 2 0) (width .2) (layer F.Cu) (uuid d004))
 (via micro (at 2 2) (size .5) (drill .2) (layers F.Cu B.Cu) (uuid d005))
 (zone (net 1) (layer F.Cu) (polygon (pts (xy 0 0) (xy 10 0) (xy 0 12)))
    (filled_polygon (layer F.Cu) (pts (xy 1 1) (xy 9 1) (xy 1 9))) (filled_polygon (layer B.Cu) (pts (xy 1 1) (xy 9 1) (xy 1 9))))
 (dimension (uuid d006)) (future_pcb_feature (uuid d007)))`);
const project = file("main.kicad_pro", JSON.stringify({net_settings: {classes: [{name:"Default", clearance:.2}, {name:"Power", track_width:.6, via_diameter:1}, {name:"Unused", clearance:.8}],
  netclass_assignments:{GND:["Power", "Default"]}, netclass_patterns:[{pattern:"V*", netclass:"Power"},{pattern:"Z*",netclass:"Unused"}]},
  board:{design_settings:{rules:{min_clearance:.3}}}, future_settings:{a:1}}));
{
  const files = [schematic, file("child.kicad_sch", "(kicad_sch (version 20250114))"), board, project];
  const sink = recorder(), results = read(files, sink);
  assert.deepEqual(results, read(files), "source observations leave the parsed native projects byte-equivalent");
  const placements = ofKind(sink, "part").filter(r => r.source.file === schematic.name);
  assert.deepEqual(placements.map(r => r.status), ["kept", "kept", "dropped"]);
  assert.ok(placements[0].source.object.includes("aaaa"));
  assert.notEqual(placements[0].source.object, placements[1].source.object, "duplicate IDs and designators remain distinct source occurrences");
  assert.equal(ofKind(sink, "pin").length, 1, "electrical pin source counted once across repeated placements");
  assert.deepEqual(statuses(sink, "sheet-link"), ["kept", "dropped"]);
  assert.deepEqual(statuses(sink, "sheet-entry"), ["approximated"]);
  assert.deepEqual(statuses(sink, "bus-alias"), ["approximated"], "an alias is written out as its members");
  assert.deepEqual(statuses(sink, "track"), ["kept", "dropped", "dropped", "kept"], "arc tracks stay true arcs");
  assert.deepEqual(statuses(sink, "pad"), ["kept", "kept", "approximated"], "a pin name copied to a pad is not a loss");
  const offsetPad = ofKind(sink, "pad")[1];
  assert.equal(offsetPad.target.slotLength, 2);
  assert.deepEqual([offsetPad.target.x, offsetPad.target.y, offsetPad.target.padStack.Mid.x, offsetPad.target.padStack.Mid.y], [1, 3, 1.1, 3], "the hole stays and the copper moves");
  assert.equal(offsetPad.reason, undefined, "an oval, its slot and its offset are the same in the editor");
  assert.deepEqual(statuses(sink, "pad-field"), ["dropped"]);
  assert.deepEqual(statuses(sink, "via"), ["kept"], "a microvia");
  assert.deepEqual(statuses(sink, "pour-fill"), ["kept", "dropped"]);
  assert.deepEqual(statuses(sink, "netclass"), ["kept", "kept", "dropped"]);
  assert.deepEqual(statuses(sink, "netclass-assignment"), ["kept"]);
  assert.deepEqual(statuses(sink, "netclass-pattern"), ["approximated", "dropped"]);
  assert.deepEqual(statuses(sink, "board-rule"), ["kept"]);
  const plotSettings = ofKind(sink, "board-setting").filter(row => row.source.file === board.name);
  assert.deepEqual(plotSettings.map(row => [row.source.object.split("/").at(-1).split(" ")[0], row.status]),
    [["pad_to_mask_clearance", "kept"], ["pad_to_paste_clearance", "kept"], ["solder_mask_min_width", "dropped"]]);
  assert.deepEqual(statuses(sink, "unknown"), ["dropped", "dropped", "dropped"]);
  const native = results.flatMap(r => r.documents).flatMap(d => d.items.map(i => i.id)).sort();
  assert.deepEqual(sink.outputs.map(r => r.item.id).sort(), native, "all actual editor objects have an originating source");
}
{
  const symbol = file("L.kicad_sym", `(kicad_symbol_lib (version 20241118) (symbol "S" (property "Reference" "U") (property "Footprint" "One:Common")
   (symbol "S_1_1" (pin input line (at 0 0) (length 1) (name IN) (number 1))))
   (symbol "S") (symbol "Inherited" (extends S)) (symbol "Missing" (extends None)) (symbol "P" (power)))`);
  const module = `(footprint "Common" (layer F.Cu) (pad "1" smd rect (at 0 0) (size 1 1) (layers F.Cu))
    (model "part.wrl" (offset (xyz 1 2 3))) (model "other.step"))`;
  const selected = [symbol, file("Common.kicad_mod", module, "One.pretty/Common.kicad_mod"),
    file("Common.kicad_mod", module.replace("size 1 1", "size 2 1"), "Other.pretty/Common.kicad_mod")];
  const sink = recorder(), origins = new Map();
  const results = read(selected, sink, {libraryOrigins: origins});
  assert.deepEqual(results, read(selected));
  const lib = results[0].library, s = lib.find(d => d.name === "S"), inherited = lib.find(d => d.name === "Inherited");
  assert.equal(results[0].pairing.paired, 2);
  assert.deepEqual(statuses(sink, "symbol-definition"), ["dropped", "kept", "approximated", "dropped", "dropped"]);
  assert.deepEqual(statuses(sink, "footprint-link"), ["kept", "kept"]);
  assert.deepEqual(statuses(sink, "model3d"), ["approximated", "kept", "approximated", "kept"]);
  assert.equal(ofKind(sink, "pin").length, 1, "inheriting a body does not duplicate its source pin");
  assert.deepEqual(s.footprint.pads.map(p => p.w), [1]);
  assert.equal(s.source.footprint.sha256, WaffleSourceFile.sha256(selected[1].bytes));
  assert.deepEqual(origins.get(inherited.id).map(f => f.path), ["L.kicad_sym", "One.pretty/Common.kicad_mod"]);
  assert.ok(ofKind(sink, "pad").every(r => r.source.file.endsWith(".pretty/Common.kicad_mod")));
  const unchanged = read(selected, recorder(), {existing:lib});
  assert.equal(unchanged[0].pairing.skipped, 3);
  assert.equal(unchanged[0].library.length, 0);
}
{
  const source = `(footprint "Slotted" (layer F.Cu)
    (pad "1" thru_hole rect (at 0 0 15) (size 3 3) (drill oval 2 .6 (offset 0 0)) (layers "*.Cu" "*.Mask")))`;
  const sink = recorder();
  const first = L.readFootprint(source, {file: "Slotted.kicad_mod", fidelity: sink});
  assert.deepEqual(statuses(sink, "pad"), ["kept"]);
  assert.deepEqual(first.def.footprint.pads.map(pad => [pad.drill, pad.slotLength, pad.plated]), [[.6, 2, true]]);
  const symbol = file("Pins.kicad_sym", `(kicad_symbol_lib (version 20241118)
    (symbol "Pin" (property "Reference" "J") (property "Footprint" "Slotted")
      (symbol "Pin_1_1" (pin passive line (at 0 0) (length 1) (name "pin") (number "1")))))`);
  for (const axisSizes of ["1.5 .6", ".6 2"]) {
    const inputs = [symbol, file("Slotted.kicad_mod", source, "First.pretty/Slotted.kicad_mod"),
      file("Slotted.kicad_mod", source.replace("oval 2 .6", "oval " + axisSizes), "Second.pretty/Slotted.kicad_mod")];
    const {report} = L.pair(inputs);
    assert.equal(report.ambiguous.length, 1, "different slot length or axis makes same-name footprints distinct");
    assert.equal(report.identical.length, 0);
  }
}
{
  const omitted = recorder();
  const r = L.pair([file("F.kicad_mod", '(footprint F (layer F.Cu) (pad "1" smd rect (at 0 0) (size 1 1) (layers F.Cu)))')],
    {footprints: false, fidelity: omitted});
  assert.equal(r.library.length, 0);
  assert.deepEqual(statuses(omitted, "footprint-definition"), ["dropped"]);
  assert.deepEqual(statuses(omitted, "pad"), ["dropped"]);
  const broken = recorder();
  read([file("broken.kicad_sch", `(kicad_sch (lib_symbols (symbol A (symbol A_1_1
   (pin input line (at 1 1) (length 2) (name IN) (number 1)) (polyline (pts (arc (mid 0 1) (end 1 1)))))))
   (symbol (lib_id A) (uuid bad1) (at 0 0)))`)], broken);
  assert.deepEqual(statuses(broken, "part"), ["dropped"]);
  assert.deepEqual(statuses(broken, "pin"), ["dropped"], "partial geometry is discarded when its containing definition fails");
}
{
  const audit=recorder(), source=file("legacy.kicad_pcb", `(kicad_pcb (version 20171130)
    (net 1 "POWER") (net_class Power "" (via_dia 1.1) (via_drill .45) (add_net "POWER"))
    (via (at 4 5) (size .76) (drill .4) (layers "F.Cu" "B.Cu") (net 1)))`);
  const legacy=read([source],audit)[0].documents[0];
  const limits=WaffleRules.resolver(legacy).viaLimits;
  assert.deepEqual([limits("POWER").diameter,limits("POWER").drill,limits("POWER").minDrill,limits("POWER").ring],[1.1,.45,0,0]);
  assert.deepEqual(statuses(audit,"netclass"),["kept"]);
  const custom=file("legacy.kicad_dru",`# native KiCad comments
(version 1)
(rule "All holes" (constraint hole_size (min .5mm)))
(rule "Power via" (condition "A.Type == 'Via' && A.hasNetclass('Power')")
  (constraint via_diameter (min 0.8mm)) (constraint hole_size (min .42mm)))
(rule "Unsupported conditional hole" (condition "A.intersectsArea('Dense')") (constraint hole_size (min .7mm)))`);
  const sink=recorder(), linked=read([custom,source],sink)[1].documents[0];
  const via=WaffleRules.resolver(linked).viaLimits("POWER");
  assert.deepEqual([via.minDiameter,via.minDrill],[.8,.42],"later via-only bore rule overrides a generic hole constraint");
  assert.deepEqual(statuses(sink,"custom constraint"),["dropped","kept","kept","kept"]);
  assert.match(ofKind(sink,"custom constraint")[0].reason,/Unsupported custom rule condition/);
  assert.throws(()=>F.readSet([custom]),/matching .kicad_pcb/);
}
if (globalThis.WaffleTranslators) {
  const rejected = file("scrub.kicad_pcb", `(kicad_pcb (version 20240108)
    (segment (start 1 1) (end 2 2) (layer F.Cu) (width .25) (uuid aa01))
    (segment (start 0 0) (end 2000000 0) (layer F.Cu) (width .25) (uuid aa02))
    (footprint "F" (at 0 0) (layer F.Cu) (uuid aa03)
      (pad 1 smd rect (at 1 1) (size 1 1) (layers F.Cu))
      (pad 2 smd rect (at 1 1) (size -3 1) (layers F.Cu))))`);
  const {model, report} = fixed(() => WaffleTranslators.import([rejected]));
  const track = report.kinds.find(r => r.kind === "track"), pad = report.kinds.find(r => r.kind === "pad");
  assert.equal(track.kept, 1); assert.equal(track.dropped, 1);
  assert.ok(track.references.some(r => r.status === "dropped" && /aa02/.test(r.source.object)));
  assert.equal(pad.kept, 1); assert.equal(pad.dropped, 1);
  assert.equal(report.modelObjects.find(r => r.kind === "track").count, 1);
  assert.equal(model.documents[0].items.filter(i => i.kind === "track").length, 1);
}
// Locks: each way KiCad writes one (a bare word in KiCad 6–7, "(locked)", "(locked yes)" in KiCad 8+)
// lands in the editor's own `locked` field on every free object, zone and footprint. A name or text
// that is the word itself is not a lock. Objects inside a footprint have no lock: a note counts them.
{
  const pcb = file("locks.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
   (net 1 "N")
   (footprint "L:Bare" locked (layer "F.Cu") (at 1 1) (uuid f001)
     (pad "1" smd rect locked (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "N"))
     (fp_line (start 0 0) (end 1 0) (stroke (width .1) (type solid)) (layer "F.SilkS") (locked yes) (uuid f011)))
   (footprint "L:Listed" (locked yes) (layer "F.Cu") (at 5 1) (uuid f002) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (locked no)))
   (footprint "locked" (layer "F.Cu") (at 9 1) (uuid f003) (pad "locked" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))
   (segment locked (start 0 5) (end 3 5) (width .25) (layer "F.Cu") (net 1) (uuid a001))
   (segment (start 3 5) (end 6 5) (width .25) (locked) (layer "F.Cu") (net 1) (uuid a002))
   (segment (start 6 5) (end 9 5) (width .25) (locked yes) (layer "F.Cu") (net 1) (uuid a003))
   (segment (start 9 5) (end 9 8) (width .25) (locked no) (layer "F.Cu") (net 1) (uuid a004))
   (arc (start 0 8) (mid 1 9) (end 2 8) (width .2) (layer "F.Cu") (locked yes) (net 1) (uuid a005))
   (via blind locked (at 3 8) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net 1) (uuid a006))
   (via (at 5 8) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net 1) (uuid a007))
   (gr_line (start 0 12) (end 4 12) (stroke (width .1) (type solid)) (layer "F.SilkS") (locked yes) (uuid a008))
   (gr_poly locked (pts (xy 5 12) (xy 6 12) (xy 6 13)) (stroke (width 0) (type solid)) (fill solid) (layer "F.Cu") (uuid a009))
   (gr_text "locked" (at 1 15) (layer "F.SilkS") (uuid a010) (effects (font (size 1 1))))
   (gr_text locked "Six" (at 4 15) (layer "F.SilkS") (uuid a011) (effects (font (size 1 1))))
   (gr_text "Listed" (at 7 15) (layer "F.SilkS") (locked yes) (uuid a012) (effects (font (size 1 1))))
   (gr_text locked "locked" (at 10 15) (layer "F.SilkS") (uuid a013) (effects (font (size 1 1))))
   (gr_line (start 0 0) (end 20 0) (stroke (width .1) (type solid)) (layer "Edge.Cuts") (uuid e001))
   (gr_line (start 20 0) (end 20 20) (stroke (width .1) (type solid)) (layer "Edge.Cuts") (locked yes) (uuid e002))
   (gr_line (start 20 20) (end 0 20) (stroke (width .1) (type solid)) (layer "Edge.Cuts") (uuid e003))
   (gr_line (start 0 20) (end 0 0) (stroke (width .1) (type solid)) (layer "Edge.Cuts") (uuid e004))
   (zone (net 1) (net_name "N") (layers "F.Cu" "B.Cu") (uuid z001) (locked yes) (polygon (pts (xy 10 10) (xy 14 10) (xy 14 14))))
   (zone (net 0) (net_name "") (layer "F.Cu") (uuid z002) (locked yes) (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour allowed) (footprints allowed))
     (polygon (pts (xy 15 10) (xy 18 10) (xy 18 13)))))`);
  const sink = recorder(), [result] = read([pcb], sink), doc = result.documents[0];
  const bySource = new Map(doc.items.filter(i => i.kicadSourceId).map(i => [i.kicadSourceId, i]));
  const locked = id => bySource.get(id)?.locked === true;
  assert.deepEqual(["f001", "f002", "f003"].map(locked), [true, true, false], "a footprint lock in either form; a footprint named locked is not one");
  assert.deepEqual(["a001", "a002", "a003", "a004", "a005", "a006", "a007"].map(locked), [true, true, true, false, true, true, false], "tracks, arcs and vias");
  for (const item of doc.items) if (item.locked !== undefined) assert.equal(item.locked, true, "an unlocked object has no locked field, as in the editor");
  const graphic = doc.items.filter(i => i.kind === "graphic" && !i.keepout && i.layer !== "Keepout"), labels = doc.items.filter(i => i.kind === "label");
  assert.deepEqual(graphic.map(i => !!i.locked), [true, true], "board drawings, on copper or not");
  // KiCad writes a text's bare word before the text: (gr_text locked "Six" ...).
  assert.deepEqual(labels.map(i => [i.text, !!i.locked]), [["locked", false], ["Six", true], ["Listed", true], ["locked", true]],
    "a text's lock before its text, or listed; a text that reads locked is not a lock");
  const zones = doc.items.filter(i => i.kind === "polygon"), keepout = doc.items.find(i => i.kind === "graphic" && i.keepout);
  assert.deepEqual(zones.map(z => [z.layer, !!z.locked]), [["Top", true], ["Bottom", true]], "each layer's pour of a locked zone");
  assert.equal(keepout.locked, true, "a rule area");
  assert.deepEqual(doc.notes.filter(n => /^Locks/.test(n)), ["Locks on objects inside footprints not kept (2)",
    "Locks on board outline drawings not kept: the board shape has no lock"]);
  const def = result.library.find(d => d.footprint.pads.length && d.footprint.shapes.length);
  assert.ok([...def.footprint.pads, ...def.footprint.shapes].every(p => !("locked" in p)), "a footprint's pads and drawings carry no lock");
  // The Import Report: nothing on a free object or zone says its lock was dropped, and a footprint
  // child's lock is named on its own record.
  assert.ok(!sink.rows.some(r => /lock state is omitted\.$/.test(r.reason || "")), "no free object is reported as losing its lock");
  assert.ok(!sink.rows.some(r => r.kind === "footprint-setting" && /locked/.test(r.source.object)), "a footprint's own lock is not a dropped setting");
  const childRows = sink.rows.filter(r => /inside a footprint has no lock/.test(r.reason || ""));
  assert.deepEqual(childRows.map(r => [r.kind, r.status]), [["pad", "approximated"], ["graphic", "approximated"]]);
  assert.ok(Waffle.validate({...Waffle.project("Locks"), documents: [{...doc, rules: undefined}], library: result.library}), "the model accepts every kept lock");
}
console.log("PASS KiCad source identities, hierarchical links, project rules, real conversion branches and paired library origins");
// An import holds what its first save reads back (format-2-model.js quantize): the sampled points of an arc
// on the 1 nm grid and angles in [0, 360), so nothing a board makes changes when it is first saved.
{
  const pcb = file("grid.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) (net 0 "") (net 1 "N")
   (footprint "L:Turned" (layer "F.Cu") (at 5 5 -90) (uuid f001) (pad "1" smd rect (at 0.5 0 -90) (size 1 0.6) (layers "F.Cu") (net 1 "N"))
     (fp_arc (start -1 0) (mid 0 -1.1) (end 1 0) (stroke (width .1) (type solid)) (layer "F.SilkS") (uuid f011)))
   (arc (start 0 8) (mid 1.3 9.1) (end 2.7 8) (width .2) (layer "F.Cu") (net 1) (uuid a001))
   (gr_arc (start 5.1 30.3) (mid 10.07 25.11) (end 15.3 30.7) (stroke (width 0.15) (type solid)) (layer "F.SilkS") (uuid a002)))`);
  const [imported, reopened] = require("../support/native-cad.cjs").importAndReopened(fixed(() => WaffleTranslators.import([pcb])));
  assert.deepEqual(imported, reopened, "a KiCad board reads back from its first save as imported");
  console.log("PASS KiCad import holds what its first save reads back");
}

// One completed document is attributed once. Board and project exports of one polyline
// agree, rules stay out of those counts, and the Altium sibling keeps its STEP sidecar.
for (const name of ["parts","hierarchy","stackup","net-intent","signals","altium-rules","query","component-classes","pcb-appearance","pcb-text-rich","pcb-text","pcb-draw","designator-place","zip","schematic-output","kicad-export","kicad-schematic","altium-rule-conversion","altium-export","translator-provenance","translator-exports"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
{
  const model = Waffle.project("Board"), doc = model.documents.find(d => d.kind === "pcb");
  doc.name = "board"; doc.outline = [[0,0],[20,0],[20,10],[0,10]];
  const poly = {id:"P1",kind:"track",layer:"Top",net:"N1",width:.25,points:[[1,1],[6,1],[6,4],[9,4]]};
  doc.items = [poly];
  doc.bodyModels = [{id:"step",file:"board.step",stepText:"ISO-10303-21;\nEND-ISO-10303-21;\n"}];
  const sibling = Waffle.project("Sibling"), other = sibling.documents.find(d => d.kind === "pcb");
  other.name = "sibling"; other.outline = [[0,0],[8,0],[8,8],[0,8]];
  other.items = [{id:"P2",kind:"track",layer:"Top",net:"N2",width:.2,points:[[1,1],[3,2]]}];
  const run = (id, value, options, bare) => {
    const rows = [], fidelity = {add:(kind,status,source,reason,count=1) => rows.push({kind,status,source,reason,count}), note(){}};
    const saved = globalThis.WaffleRules;
    if (bare) { globalThis.WaffleRules = undefined; WaffleKernelHost.provide("rulesEngine", null); }
    try { return {rows, out:WaffleTranslatorExports[id].export(value, options, fidelity)}; }
    finally { globalThis.WaffleRules = saved; WaffleKernelHost.provide("rulesEngine", saved); }
  };
  const board = run("kicad", model, {scope:"document", documentId:doc.id, primaryOnly:true});
  const project = run("kicad", model, {scope:"project"});
  const selected = run("altium", model, {scope:"document", documentId:doc.id}, true);
  const packed = run("altium", model, {scope:"project"}, true);
  const siblingOut = run("altium", sibling, {scope:"document", documentId:other.id}, true);
  const seg = rows => rows.find(r => r.kind === "KiCad segments" && r.source.object === doc.id);
  assert.equal(seg(board.rows).count, poly.points.length - 1);
  assert.deepEqual(seg(board.rows), seg(project.rows));
  assert.equal(board.rows.find(r => r.kind === "PCB document" && r.status === "kept").reason, "Written to board.kicad_pcb.");
  assert.equal(project.rows.find(r => r.kind === "PCB document" && r.status === "kept").reason, "Written to board.kicad_pcb.");
  assert.equal(board.rows.find(r => r.kind === "track" && r.status === "kept").source.object, doc.id + "/P1");
  assert.deepEqual(board.out.files.map(f => f.name), ["board.kicad_pcb"]);
  for (const result of [board, project, selected, packed, siblingOut]) assert.ok(!result.rows.some(r => r.kind.endsWith(" rules")));
  const altiumTracks = rows => rows.find(r => r.kind === "Altium tracks");
  assert.equal(altiumTracks(selected.rows).count, poly.points.length - 1);
  assert.deepEqual(altiumTracks(selected.rows), altiumTracks(packed.rows));
  assert.ok(selected.rows.some(r => r.kind === "STEP sidecar" && r.status === "kept" && r.source.file === "board.step"));
  assert.ok(packed.rows.some(r => r.kind === "STEP sidecar" && r.status === "kept" && r.source.file === "board.step"));
  assert.equal(siblingOut.rows.find(r => r.kind === "track" && r.status === "kept").source.object, other.id + "/P2");
  assert.equal(altiumTracks(siblingOut.rows).count, 1);
  const textOf = result => result.out.files.find(f => f.name.endsWith(".kicad_pcb")).text;
  for (let i = 1; i < poly.points.length; i++) {
    const stamp = WaffleKiCadRecords.uid(doc.id + "\u001fP1/segment/" + i);
    assert.ok(textOf(board).includes(stamp) && textOf(project).includes(stamp));
  }
}

if (process.argv[2] === "--corne") {
  // python3 tests/real-history/fetch.py populates the read-only public cache.
  // node tests/formats/translator-kicad.cjs --corne [path/to/corne-cache]
  const corpus = String.raw`
import base64, json, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd() / 'tests/real-design-tour'))
import fixtures
repo, rev, stem, *_ = fixtures.KICAD['corne']
reader = fixtures.History(Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else Path.home() / '.cache/waffle/project-history' / repo)
tree = reader.tree(rev)
paths = [stem + ext for ext in ('.kicad_pro', '.kicad_sch', '.kicad_pcb')]
paths += ['pcbs/common/left.kicad_sch','pcbs/common/right.kicad_sch']
paths += sorted(p for p in tree if p.endswith(('.kicad_sym','.kicad_mod')))
print(json.dumps([{'path': p, 'bytes': base64.b64encode(reader.bytes(tree[p])).decode('ascii')} for p in paths]))
`;
  const json = require("node:child_process").execFileSync("python3", ["-c", corpus, ...process.argv.slice(3)], {cwd:path.join(__dirname, "../.."), maxBuffer:16*1024*1024});
  const inputs = JSON.parse(json).map(f => ({name:path.basename(f.path), path:f.path, bytes:new Uint8Array(Buffer.from(f.bytes, "base64"))}));
  const designs = inputs.filter(f => !L.handles(f.name)), libraries = inputs.filter(f => L.handles(f.name));
  assert.equal(designs.length, 5); assert.equal(libraries.length, 30);
  for (const [label, files] of [["design", designs], ["libraries", libraries]]) {
    const evidence = recorder(), results = read(files, evidence);
    assert.deepEqual(results, read(files), "Corne with and without fidelity observations");
    const docs = results.flatMap(r => r.documents);
    if (label === "design") {
      assert.deepEqual(docs.map(d => d.items.length).sort((a,b) => a-b), [2,463,464,4625]);
      assert.equal(ofKind(evidence, "part").length, 358);
      assert.equal(ofKind(evidence, "pad").length, 950);
      assert.deepEqual(statuses(evidence, "sheet-link"), ["kept", "kept"]);
      assert.equal(evidence.outputs.length, docs.reduce((n,d) => n+d.items.length, 0));
    } else {
      assert.equal(results.flatMap(r => r.library).length, 37);
      assert.equal(ofKind(evidence, "footprint-definition").length, 29);
      assert.equal(ofKind(evidence, "symbol-definition").length, 13);
      assert.equal(ofKind(evidence, "model3d").length, 18);
    }
    if (globalThis.WaffleTranslators) {
      const {model, report, provenance} = fixed(() => WaffleTranslators.import(files));
      const actual = new Map();
      for (const d of model.documents) for (const i of d.items) {
        const key = d.kind + "/" + i.kind;
        actual.set(key, (actual.get(key) || 0) + 1);
      }
      assert.deepEqual(new Map(report.modelObjects.map(r => [r.documentKind + "/" + r.kind, r.count])), actual);
      assert.deepEqual(provenance.files.map(f => f.sha256), files.map(f => WaffleSourceFile.sha256(f.bytes)));
    }
    console.log("PASS pinned Corne " + label + " (" + files.length + " original files, " + evidence.rows.length + " observed source records)");
  }
}
// A large board imports: the report counts what it has no room to list, and kept footprint drawings share one address.
{
  const board = body => file("large.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user)) (net 0 "") (net 1 "A") ${body})`);
  const lines = Array.from({length: 400}, (_, i) => `(fp_line (start 0 ${i}) (end 1 ${i}) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))`).join("");
  const drawn = WaffleTranslators.import([board(`(footprint "L:F" (layer "F.Cu") (at 0 0) ${lines})`)]).report.kinds.find(k => k.kind === "graphic");
  assert.deepEqual([drawn.kept, drawn.referenceCount, drawn.references[0].count], [400, 1, 400]);
  const count = 250000, hex = n => n.toString(16).padStart(12, "0");
  const {model, report} = WaffleTranslators.import([board(Array.from({length: count}, (_, i) =>
    `(segment (start ${i % 500} ${i / 500 | 0}) (end ${i % 500 + .5} ${i / 500 | 0}) (width 0.1) (layer "F.Cu") (net 1) (uuid "00000000-0000-4000-8000-${hex(i)}"))`).join("\n"))], {referencePage: {kind: "track", offset: 0, limit: 1}});
  assert.equal(model.documents[0].items.length, count);
  const tracks = report.kinds.find(k => k.kind === "track");
  assert.equal(tracks.kept, count);
  assert.ok(tracks.referenceCount < count, "the last tracks are counted, not listed");
  assert.equal([...WaffleTranslatorRegistry.references(tracks)].reduce((n, r) => n + r.count, 0), count);
  assert.equal(report.notes.filter(n => /more objects than the report lists/.test(n)).length, 1);
  assert.equal(report.notes.filter(n => /Net classes and board limits were not read/.test(n)).length, 1, "a note is in the report once");
  console.log("PASS a large KiCad board imports with a report that counts what it cannot list");
}

// Text variables: KiCad's netlist and plots of these files show the same texts (kicad-cli 10.0.9).
{
  const project = {name: "vars.kicad_pro", content: JSON.stringify({text_variables: {RAIL: "3V3", NEST: "${RAIL}_N", LOOP: "${LOOP}", TITLE: "Project title", EMPTY: "", UNUSED: "x"}})};
  const at = "(at 0 0 0)", font = "(effects (font (size 1 1) (thickness 0.15)))";
  const block = '(title_block (title "${TITLE}") (rev "7") (comment 1 "Remark"))';
  const label = (text, n) => `(label "${text}" (at ${10 * n} 0 0) (uuid "e0000000-0000-4000-8000-00000000000${n}"))`;
  const symbol = (ref, value, fields = "") => `(symbol (lib_id "X:R") (at 50 50 0) (unit 1) (uuid "e1000000-0000-4000-8000-0000000000${ref.slice(1).padStart(2, "0")}") (property "Reference" "${ref}" ${at}) (property "Value" "${value}" ${at}) ${fields})`;
  const sheet = `(kicad_sch (version 20250114) (uuid "e2000000-0000-4000-8000-000000000001") ${block}
    (lib_symbols (symbol "X:R" (property "Reference" "R" ${at}) (property "Value" "R" ${at}) (symbol "R_1_1" (pin passive line (at 0 0 0) (length 1) (name "1") (number "1"))))
      (symbol "power:V" (power) (property "Reference" "#PWR" ${at}) (property "Value" "V" ${at}) (symbol "V_1_1" (pin power_in line (at 0 0 90) (length 0) (name "V") (number "1")))))
    ${["${RAIL}", "A_${NEST}", "${LOOP}", "${rail}", "\\\\${RAIL}"].map(label).join(" ")}
    ${symbol("R1", "${myval}", `(property "MYVAL" "33k" ${at})`)} ${symbol("R2", "${R1:VALUE}/${RAIL}")} ${symbol("R3", "${RAIL}", `(property "RAIL" "own" ${at}) (property "Datasheet" "\${KIPRJMOD}/x.pdf" ${at})`)}
    (symbol (lib_id "power:V") (at 90 90 0) (unit 1) (uuid "e1000000-0000-4000-8000-000000000099") (property "Reference" "#PWR01" ${at}) (property "Value" "\${RAIL}" ${at})))`;
  const board = `(kicad_pcb (version 20241229) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "Front ink")) ${block}
    (footprint "L:F" (layer "F.Cu") (at 80 10) (property "Reference" "U1" ${at} (layer "F.SilkS") ${font}) (property "Value" "v\${RAIL}" ${at} (layer "F.SilkS") ${font}) (property "MPN" "m1" ${at} (layer "F.Fab") (hide yes) ${font})
      ${["${REFERENCE} ${RAIL}", "${LAYER}", "${MPN}", "x${EMPTY}x", "${NONE}"].map(text => `(fp_text user "${text}" ${at} (layer "F.SilkS") ${font})`).join(" ")})
    ${["r${RAIL}", "${TITLE}", "${REVISION} ${COMMENT1}", "${LAYER}", "${FILENAME}", "${PROJECTNAME}", "${U1:VALUE}"].map(text => `(gr_text "${text}" (at 20 10 0) (layer "F.SilkS") ${font})`).join(" ")})`;
  const {model, report} = WaffleTranslators.import([project, {name: "vars.kicad_sch", content: sheet}, {name: "vars.kicad_pcb", content: board}].map(f => file(f.name, f.content)));
  const doc = kind => model.documents.find(d => d.kind === kind), texts = (kind, item) => doc(kind).items.filter(i => i.kind === item).map(i => i.text);
  const values = kind => doc(kind).items.filter(i => i.kind === "part").map(i => i.value);
  assert.deepEqual(texts("schematic", "netlabel"), ["3V3", "A_3V3_N", "${LOOP}", "${rail}", "${RAIL}"]);
  assert.deepEqual(texts("schematic", "power"), ["3V3"]);
  assert.deepEqual(values("schematic"), ["33k", "33k/3V3", "own"]);
  assert.deepEqual(texts("pcb", "label"), ["r3V3", "Project title", "7 Remark", "Front ink", "vars.kicad_pcb", "vars", "v3V3"]);
  assert.deepEqual(values("pcb"), ["v3V3"]);
  const part = doc("pcb").items.find(i => i.kind === "part"), def = model.library.find(d => d.id === part.def);
  assert.deepEqual(def.footprint.shapes.filter(s => s.kind === "text").map(s => Waffle.partText(s.text, {...part, ref: "U9"}, def)), ["U9 3V3", "Front ink", "m1", "xx", "${NONE}"]);
  const notes = report.notes.filter(n => /Text variables without a value/.test(n));
  assert.equal(notes.length, 2, "one note for each file: " + notes);
  assert.ok(notes.some(n => n.endsWith("${LOOP}, ${rail}.")) && notes.some(n => n.endsWith("${NONE}.")), String(notes));
  const row = report.kinds.find(k => k.kind === "text-variable");
  assert.deepEqual([row.kept, row.dropped], [5, 1], "no text names UNUSED");
  console.log("PASS KiCad text variables in net names, values, board and footprint text");
}
// A footprint or symbol library in KiCad 10's format says nothing about a newer KiCad.
{
  const pad = '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))';
  const {report} = WaffleTranslators.import([file("Ten.kicad_mod", `(footprint "Ten" (version 20260206) (generator "pcbnew") (generator_version "10.0") (layer "F.Cu") ${pad})`),
    file("Ten.kicad_sym", '(kicad_symbol_lib (version 20251024) (generator "kicad_symbol_editor") (generator_version "10.0") (symbol "S" (property "Reference" "U" (at 0 0 0)) (property "Footprint" "Ten" (at 0 0 0)) (symbol "S_1_1" (pin passive line (at 0 0 0) (length 1) (name "1") (number "1")))))')]);
  assert.deepEqual(report.notes.filter(n => /newer|not recognise/i.test(n)), []);
}
// KiCad's hole-to-hole check (kicad-cli 10.0.9) skips slots; the report says that Waffle's does not.
{
  const reasons = drill => WaffleTranslators.import([file("h.kicad_pro", JSON.stringify({board: {design_settings: {rules: {min_hole_to_hole: .25}}}})),
    file("h.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal)) (net 0 "") (footprint "L:H" (layer "F.Cu") (at 5 5) (pad "1" thru_hole oval (at 0 0) (size 2 4) (drill ${drill}) (layers "*.Cu"))))`)])
    .report.kinds.find(k => k.kind === "board-rule").references.map(r => r.reason);
  assert.deepEqual(reasons("oval 1 2"), ["KiCad leaves slots out of this check; Waffle includes them."]);
  assert.deepEqual(reasons("1"), [undefined]);
}

// KiCad export placedModels() must not let doc.bodyModels shadow fp.bodyModels for footprintModel: true bodies.
{
  const model = Waffle.project("KiCadFpCollision"), doc = model.documents.find(d => d.kind === "pcb");
  doc.name = "collision"; doc.outline = [[0, 0], [20, 0], [20, 10], [0, 10]];
  const boardStep = "ISO-10303-21;\n/* board */\nEND-ISO-10303-21;\n";
  const fpStep = "ISO-10303-21;\n/* fp */\nEND-ISO-10303-21;\n";
  const fpRef = {mediaType: "model/step", sha256: "b".repeat(64), byteLength: fpStep.length};
  doc.bodyModels = [
    {id: "m1", file: "unrelated-board-model.step", stepText: boardStep},
    {id: "m2", file: "doc-inline.step", stepText: boardStep}
  ];
  const def = {
    id: "def-kc-fp", name: "KC_FP", prefix: "U", value: "IC",
    footprint: {
      name: "KC_FP",
      pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}],
      shapes: [],
      bodies3d: [{
        type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
        identifier: "FP", modelId: "m1", at: [0, 0], angle: 0, rotation: [0, 0, 0],
        dz: 0, minZ: 0, maxZ: 2, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
      }],
      bodyModels: [
        {id: "m1", file: "fp-native.step", model: fpRef},
        {id: "m1-alias", file: "fp-native-alias.step", assetId: "m1"}
      ]
    }
  };
  model.library = [def];
  const part = {
    id: "u1", kind: "part", def: def.id, ref: "U1", value: "IC", x: 10, y: 5, angle: 0, layer: "Top", pinNets: {},
    bodies3d: [
      {
        type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
        identifier: "FP", modelId: "m1", footprintModel: true, at: [0, 0], angle: 0, rotation: [0, 0, 0],
        dz: 0.5, minZ: 0.5, maxZ: 2.5, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
      },
      {
        type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
        identifier: "FP_ALIAS", modelId: "m1-alias", footprintModel: true, at: [2, 0], angle: 0, rotation: [0, 0, 0],
        dz: 0.5, minZ: 0.5, maxZ: 2.5, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
      },
      {
        type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
        identifier: "DOC", modelId: "m2", at: [4, 0], angle: 0, rotation: [0, 0, 0],
        dz: 0, minZ: 0, maxZ: 1, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
      }
    ]
  };
  doc.items = [part];
  const defs = new Map([[def.id, def]]);
  const placed = WaffleKiCadFootprint.placedModels(part, def, def.footprint, doc, defs);
  assert.deepEqual(placed.models.map(m => m.file), ["${KIPRJMOD}/fp-native.step", "${KIPRJMOD}/fp-native.step", "${KIPRJMOD}/doc-inline.step"]);
  assert.equal(placed.models[0].asset?.file, "fp-native.step");
  assert.equal(placed.models[1].asset?.file, "fp-native.step");
  assert.equal(placed.models[2].asset?.file, "doc-inline.step");
  const exported = WaffleKiCad.exportProject(model);
  const pcbText = exported.files.find(f => f.name.endsWith(".kicad_pcb")).content;
  assert.ok(pcbText.includes('(model "${KIPRJMOD}/fp-native.step"'), "KiCad PCB emits fp-native.step");
  assert.ok(pcbText.includes('doc-inline.step"') && exported.files.some(f => f.name.endsWith("/doc-inline.step")), "KiCad PCB emits doc-inline.step into .3dshapes");
  assert.ok(!pcbText.includes("unrelated-board-model.step"), "colliding doc.bodyModels must not shadow fp.bodyModels");
  console.log("PASS KiCad export placedModels() respects footprintModel: true on colliding bodyModel IDs");
}
// Deferred custom-rule verification adopts valid custom .kicad_dru copper and refuses adoption when a custom
// copper scope cannot be answered (e.g. an ambiguous component reference), keeping sourceFill intact.
if (globalThis.WaffleTranslators && globalThis.WaffleCopper && globalThis.WafflePolygonPour) {
  const boardWithZone = (refs) => `(kicad_pcb (version 20240108)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 0 "") (net 1 "GND")
    ${refs.map((ref, i) => `(footprint "L:R" (layer "F.Cu") (at ${2 + i * 3} 5) (property "Reference" "${ref}" (at 0 0)) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "GND")))`).join("\n")}
    (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "11111111-1111-4111-8111-111111111111")
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 10) (xy 0 10)))
      (filled_polygon (layer "F.Cu") (pts (xy 0 0) (xy 20 0) (xy 20 10) (xy 0 10)))))`;
  const dru = file("custom.kicad_dru", `(version 1)
(rule "PadClear" (condition "A.Type == 'Pad' && A.NetName == 'GND'") (constraint clearance (min 0.4mm)))`);
  const ok = WaffleTranslators.import([file("custom.kicad_pcb", boardWithZone(["R1"])), dru]);
  const okBoard = ok.model.documents.find(d => d.kind === "pcb");
  assert.equal(okBoard.pcbDrawing.sourceFill, undefined, "valid custom .kicad_dru adopts stored copper");
  assert.ok(okBoard.items.find(i => i.kind === "polygon").copperBasis, "valid custom .kicad_dru certifies copperBasis");
  assert.equal(WaffleCopper.currentRegions(WaffleCopper.inspect(okBoard, new Map(ok.model.library.map(d => [d.id, d])), {project: ok.model})).length, 1);
  const raw = F.readSet([file("ambig.kicad_pcb", boardWithZone(["R1", "R1"]))])[0];
  const ambigProject = Waffle.project("ambig");
  ambigProject.documents = raw.documents;
  ambigProject.library = raw.library;
  delete ambigProject.documents[0].rules;
  ambigProject.rules = WaffleRules.migrate({list: [{id: "r-ambig", name: "NearAmbig", type: "clearance", enabled: true, priority: 1,
    scope: WaffleDesignQueryRecord.create('object where near "R1" within 2mm'), scope2: WaffleDesignQueryRecord.create("object"), gap: 0.4}]});
  const deferred = new Set([ambigProject.documents[0]]);
  const adopted = WafflePolygonPour.adoptSourceCopper(ambigProject, {deferSignatures: true, deferred});
  WaffleFormat2Model.quantize(ambigProject, undefined, adopted);
  const refBoard = ambigProject.documents[0];
  assert.equal(refBoard.pcbDrawing.sourceFill, true, "unanswerable custom rule keeps sourceFill=true");
  assert.equal(refBoard.items.find(i => i.kind === "polygon").copperBasis, undefined, "refused pour gets no copperBasis");
  assert.deepEqual(refBoard.pcbDrawing.pours[0].links, [], "refused pour clears links");
  assert.equal(WaffleCopper.currentRegions(WaffleCopper.inspect(refBoard, new Map(ambigProject.library.map(d => [d.id, d])), {project: ambigProject})).length, 0);
  // Unicode whitespace in numeric coordinates must be rejected, not coerced to 0.
  const nbsp = read([file("nbsp.kicad_pcb", `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal)) (segment (start "\u00a0" 5) (end 10 5) (width 0.25) (layer "F.Cu")))`)])[0];
  assert.equal(nbsp.documents[0].items.length, 0, "NBSP coordinate is rejected");
}
