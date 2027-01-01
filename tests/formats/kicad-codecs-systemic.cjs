"use strict";
// Systemic regression tests for KiCad board/schematic/library codecs, S-expression parser,
// layer stackup KiCad export, and polygon pour adoption / rule transition.
// 100% synthetic designs; runs under both Node and JavaScriptCore (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const mem = new Map();
globalThis.localStorage ??= {
  getItem: k => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};
for (const m of [
  "model", "parts", "sch-objects", "hierarchy", "multichannel", "spatial",
  "board-shape", "board-shape-sources", "stackup", "rigid-flex", "flex-transfer",
  "viastack", "query", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "pcb-text-rich", "pcb-text", "pcb-draw",
  "teardrops", "zip", "bom", "variants", "part-body", "fab-outputs",
  "sexpr", "kicad-records", "kicad-copper", "kicad-footprint", "kicad-library-export",
  "kicad-export", "kicad-schematic", "library-import-kicad", "import-link",
  "import-formats", "import-kicad", "format-2-codec", "format-2-units",
  "format-2-values", "format-2-model", "drc", "drc-pours"
]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const A = Waffle, S = WaffleSexpr, KR = WaffleKiCadRecords, K = WaffleKiCad;
const KS = WaffleKiCadSchematic, KL = WaffleKiCadLibraryExport, LI = WaffleLibraryImportKiCad;
const I = WaffleImportFormats, PP = WafflePolygonPour, R = WaffleRules, ST = WaffleStackup;
const F = WaffleFabOutputs, enc = new TextEncoder();
const file = (name, text) => ({name, bytes: enc.encode(text)});
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));

function importSet(files) {
  const results = I.readSet(files);
  const p = A.project("Synth");
  p.documents = results.flatMap(r => r.documents || []);
  p.library = results.flatMap(r => r.library || []);
  WaffleImportLink.reconcile(p, p.documents);
  A.validate(p);
  return {
    project: p,
    board: p.documents.find(d => d.kind === "pcb"),
    sheet: p.documents.find(d => d.kind === "schematic"),
    defs: new Map(p.library.map(d => [d.id, d])),
    results
  };
}
function reimportBoard(out, includeDru = true) {
  const list = [file(out.name, out.content)];
  for (const f of out.files || []) {
    if (f.name.endsWith(".kicad_pro") || (includeDru && f.name.endsWith(".kicad_dru"))) {
      list.push(file(f.name, f.content));
    }
  }
  return importSet(list);
}
const rectPts = (x0, y0, x1, y1) => `(xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1})`;
const boardShell = (body, {version = 20241229, layers = `(0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (39 "F.Mask" user) (41 "B.Mask" user) (44 "Edge.Cuts" user) (49 "F.Fab" user)`, setup = "", nets = `(net 0 "") (net 1 "GND")`} = {}) =>
  `(kicad_pcb (version ${version}) (generator "pcbnew") (general (thickness 1.6)) (paper "A4")
  (layers ${layers})
  ${setup}
  ${nets}
  ${body}
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;

// 1. S-expression parser rejects trailing top-level S-expressions and atoms.
{
  assert.throws(() => S.parse('(kicad_pcb (version 20240108)) (extra 1)'), /damaged|not a KiCad/);
  assert.throws(() => S.parse('(kicad_pcb (version 20240108)) trailing_atom'), /damaged|not a KiCad/);
  assert.deepEqual(S.parse('(kicad_pcb (version 20240108))\n# trailing comment\n'), ["kicad_pcb", ["version", "20240108"]]);
  console.log("PASS 1: WaffleSexpr.parse rejects trailing top-level expressions");
}

// 2. Through-board microvias preserve `micro` flag and HDI via-in-pad notes on round-trip.
{
  const pcb = boardShell(`
    (footprint "Lib:SMD" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd rect (at 0 0) (size 1.2 1.2) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "GND")))
    (via micro (at 10 10) (size 0.5) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))`);
  const imp1 = importSet([file("micro.kicad_pcb", pcb)]);
  assert.equal(imp1.board.items.find(i => i.kind === "via").microvia, true);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  assert.match(exp1.content, /\(via micro\b/);
  const imp2 = reimportBoard(exp1);
  assert.equal(imp2.board.items.find(i => i.kind === "via").microvia, true);
  const hdi = WaffleViaStack.hdi.notes(imp2.board, imp2.defs);
  assert.ok(hdi.some(n => /Via-in-pad|IPC-4761 Type VII/i.test(n)), "HDI notes preserved: " + hdi.join("; "));
  console.log("PASS 2: through-board microvias preserve micro flag and HDI notes");
}

// 3. Closed unfilled keepout polygons cover all 4 sides in KiCad export (no missing closing edge).
{
  const p = A.project("KeepoutClose"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.items.push({id: "ko1", kind: "graphic", layer: "Top", keepout: true, keepoutRestrictions: 6, points: [[2, 2], [8, 2], [8, 7], [2, 7]], closed: true, width: 0.2});
  const exp = K.exportBoard(p, b);
  const zones = S.all(S.parse(exp.content), "zone").filter(z => S.one(z, "keepout"));
  assert.equal(zones.length, 4, "all 4 sides including closing segment exported as keepout zones");
  console.log("PASS 3: closed unfilled keepout polygon exports all 4 edges");
}

// 4. Unconnected-(...) nets kept when routed or multi-pin, stripped only for single isolated unrouted pads.
{
  const pcb = boardShell(`
    (footprint "Lib:U" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "unconnected-(U1-Pad1)"))
      (pad "2" smd rect (at 4 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 2 "unconnected-(U1-Pad2)"))
      (pad "3" smd rect (at 8 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 2 "unconnected-(U1-Pad2)"))
      (pad "4" smd rect (at 12 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 3 "unconnected-(U1-Pad4)")))
    (segment (start 10 10) (end 10 15) (width 0.2) (layer "F.Cu") (net 1))
    (via (at 10 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
    (segment (start 14 10) (end 18 10) (width 0.2) (layer "F.Cu") (net 2))`,
    {nets: `(net 0 "") (net 1 "unconnected-(U1-Pad1)") (net 2 "unconnected-(U1-Pad2)") (net 3 "unconnected-(U1-Pad4)")`});
  const imp = importSet([file("unconn.kicad_pcb", pcb)]);
  const u1 = imp.board.items.find(i => i.kind === "part" && i.ref === "U1");
  const tracks = imp.board.items.filter(i => i.kind === "track");
  const via = imp.board.items.find(i => i.kind === "via");
  assert.equal(u1.pinNets["1"], "unconnected-(U1-Pad1)", "routed single-pad unconnected net kept");
  assert.equal(via.net, "unconnected-(U1-Pad1)", "via on routed unconnected net keeps net");
  assert.equal(tracks[0].net, "unconnected-(U1-Pad1)");
  assert.equal(u1.pinNets["2"], "unconnected-(U1-Pad2)", "multi-pin unconnected net kept");
  assert.equal(u1.pinNets["3"], "unconnected-(U1-Pad2)");
  assert.equal(tracks[1].net, "unconnected-(U1-Pad2)");
  assert.equal(u1.pinNets["4"] ?? "", "", "truly isolated single unrouted pad still stripped to empty net");
  console.log("PASS 4: routed & multi-pin unconnected-(...) nets preserved");
}

// 5. .kicad_pro min_through_hole_diameter preserved alongside smaller .kicad_dru hole_size, rule names preserved,
//    no spurious RoutingVias (Default), and besideZones skips unsatisfiable non-Zone typed clearance rules.
{
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_clearance: 0.15, min_through_hole_diameter: 0.508, min_via_diameter: 0.4}}},
    net_settings: {classes: [{name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.4, via_drill: 0.2}]}
  });
  const dru = `(version 1)
(rule "Hole diameter"
  (constraint hole_size (min 0.2mm) (max 6.3mm)))
(rule "Minimum Via Diameter"
  (condition "A.Type == 'Via'")
  (constraint via_diameter (min 0.45mm)))
(rule "Via to Track"
  (condition "A.Type == 'Via' && B.Type == 'Track'")
  (constraint clearance (min 0.2mm)))`;
  const pcb = boardShell(`
    (zone (net 1) (net_name "GND") (layer "F.Cu") (name "Z") (connect_pads (clearance 0.5)) (min_thickness 0.2)
      (filled_areas_thickness no) (fill yes) (polygon (pts ${rectPts(2, 2, 38, 28)}))
      (filled_polygon (layer "F.Cu") (pts ${rectPts(2, 2, 38, 28)})))`);
  const imp1 = importSet([file("rules.kicad_pcb", pcb), file("rules.kicad_pro", pro), file("rules.kicad_dru", dru)]);
  const rules1 = R.stored(imp1.board, imp1.project).list;
  assert.ok(rules1.some(r => r.name === "Hole diameter" && r.type === "holeSize"), "hole_size rule kept its name");
  assert.ok(rules1.some(r => r.name === "Minimum Via Diameter" && r.type === "viaStyle"), "via_diameter rule kept its name");
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const pro1 = JSON.parse(exp1.files.find(f => f.name.endsWith(".kicad_pro")).content);
  const dru1 = exp1.files.find(f => f.name.endsWith(".kicad_dru")).content;
  assert.equal(pro1.board.design_settings.rules.min_through_hole_diameter, 0.508, "min_through_hole_diameter not weakened to 0.2");
  assert.ok(!dru1.includes("RoutingVias (Default)"), "no spurious RoutingVias (Default) in .kicad_dru:\n" + dru1);
  assert.ok(!dru1.includes("Via to Track (zones of"), "besideZones skips unsatisfiable Via-to-Track zone rule:\n" + dru1);
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(exp2.files.find(f => f.name.endsWith(".kicad_dru")).content, dru1, ".kicad_dru fixed-point");
  console.log("PASS 5: .kicad_pro/.kicad_dru rule names, min_through_hole_diameter, RoutingVias & besideZones");
}

// 6. .kicad_dru high-speed rules: (layer outer)/(layer inner), diff_pair_gap, opt-only clearance, and deep parens guard.
{
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_clearance: 0.1}}},
    net_settings: {
      classes: [{name: "Default", clearance: 0.15, track_width: 0.2}, {name: "DIFF90", clearance: 0.15, track_width: 0.15}],
      netclass_assignments: {DP_P: "DIFF90", DP_N: "DIFF90"}
    }
  });
  const deepCond = "(".repeat(2000) + "A.NetName == 'GND'" + ")".repeat(2000);
  const dru = `(version 1)
(rule "OuterDiff"
  (layer outer)
  (condition "A.NetClass == 'DIFF90'")
  (constraint track_width (opt 0.2mm))
  (constraint diff_pair_gap (opt 0.15mm))
  (constraint clearance (opt 0.12mm)))
(rule "InnerWidth"
  (layer inner)
  (condition "A.NetClass == 'DIFF90'")
  (constraint track_width (min 0.1mm) (opt 0.14mm)))
(rule "HostileNesting"
  (condition "${deepCond}")
  (constraint clearance (min 0.2mm)))`;
  const pcb = boardShell(`
    (segment (start 2 2) (end 10 2) (width 0.2) (layer "F.Cu") (net 1))
    (segment (start 2 4) (end 10 4) (width 0.2) (layer "In1.Cu") (net 2))`,
    {layers: `(0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)`,
     nets: `(net 0 "") (net 1 "DP_P") (net 2 "DP_N") (net 3 "GND")`});
  const imp = importSet([file("hs.kicad_pcb", pcb), file("hs.kicad_pro", pro), file("hs.kicad_dru", dru)]);
  const list = R.stored(imp.board, imp.project).list;
  assert.ok(list.some(r => r.type === "diffPairsRouting" && r.gapPreferred === 0.15 && /Top.*Bottom/.test(r.scope.source)), "outer diff_pair_gap imported");
  assert.ok(list.some(r => r.type === "clearance" && r.gap === 0.12 && /Top.*Bottom/.test(r.scope.source)), "opt-only clearance imported");
  assert.ok(list.some(r => r.type === "width" && r.preferred === 0.14 && /Inner 1.*Inner 2/.test(r.scope.source)), "inner layer track_width imported");
  assert.ok(imp.board.notes.some(n => /HostileNesting/.test(n)), "deeply nested parens cleanly downgraded instead of RangeError");
  console.log("PASS 6: .kicad_dru layer outer/inner, diff_pair_gap, opt-clearance & deep parens guard");
}

// 7. Filled KiCad zone with 0 filled_polygon islands stays signed and does not cascade repour over valid fills.
{
  const pcb = boardShell(`
    (zone (net 1) (net_name "GND") (layer "F.Cu") (name "TinyEmpty") (priority 30) (connect_pads (clearance 0.2)) (min_thickness 0.25)
      (filled_areas_thickness no) (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
      (polygon (pts ${rectPts(10, 10, 10.1, 10.1)})))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (name "MainGND") (priority 0) (connect_pads (clearance 0.2)) (min_thickness 0.25)
      (filled_areas_thickness no) (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
      (polygon (pts ${rectPts(2, 2, 38, 28)}))
      (filled_polygon (layer "F.Cu") (pts ${rectPts(2, 2, 18, 28)})))`);
  const imp = importSet([file("emptyzone.kicad_pcb", pcb)]);
  assert.ok(PP.adopt(imp.board, imp.defs, {project: imp.project}, false), "source fills adopted");
  const report = PP.inspectCopper(imp.board, imp.defs, {project: imp.project});
  assert.deepEqual(report.stale, [], "empty filled zone is signed and not stale");
  const out = PP.outputCopper(imp.board, imp.defs, {project: imp.project});
  assert.equal(out.state, "current", "outputCopper preserves stored KiCad fills without cascading repour");
  assert.equal(out.regions.length, 1);
  // Also verify Format 2 round-trip keeps the empty source-filled zone certified.
  const f2 = WaffleFormat2Model.fromEditor(imp.project);
  const f2Files = new Map(f2.files.map(f => [f.path, WaffleFormat2.serialize(f.file)]));
  const reloaded = WaffleFormat2Model.projectOfFiles(f2Files, f2.manifestPath);
  const b2 = reloaded.documents.find(d => d.kind === "pcb");
  const r2 = PP.inspectCopper(b2, new Map(reloaded.library.map(d => [d.id, d])), {project: reloaded});
  assert.deepEqual(r2.stale, [], "empty filled zone stays current across Format 2 save/reload");
  console.log("PASS 7: empty filled KiCad zone signed without cascading layer repour");
}

// 8. Zero-radius stroked fp_circle pin-1 dot does not trigger objectCount mismatch / ffffffffffffffff pour staling.
{
  const pcb = boardShell(`
    (footprint "Lib:Pin1" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (fp_circle (center -1 -1) (end -1 -1) (stroke (width 0.5) (type solid)) (layer "F.Fab"))
      (fp_circle (center 1 1) (end 1 1) (stroke (width 0) (type solid)) (layer "F.Fab"))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND")))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (name "GND") (connect_pads (clearance 0.2)) (min_thickness 0.2)
      (filled_areas_thickness no) (fill yes) (polygon (pts ${rectPts(2, 2, 38, 28)}))
      (filled_polygon (layer "F.Cu") (pts ${rectPts(2, 2, 38, 28)})))`);
  const imp = importSet([file("pin1dot.kicad_pcb", pcb)]);
  assert.notEqual(imp.board.sourcePourSignature, "f".repeat(16), "stored pour signature not poisoned");
  const fp = imp.defs.get(imp.board.items.find(i => i.kind === "part").def).footprint;
  const dot = fp.shapes.find(s => s.kind === "circle");
  assert.ok(dot && Math.abs(dot.r - 0.25) < 1e-6 && dot.fill === true, "zero-radius stroked circle converted to filled dot of r=width/2");
  assert.equal(PP.outputCopper(imp.board, imp.defs, {project: imp.project}).state, "current");
  console.log("PASS 8: zero-radius stroked fp_circle preserved as dot without staling pours");
}

// 9. Single-layer KiCad flex board: no phantom Bottom pours, no .GBL Gerber, 1-layer stackup preserved & exported.
{
  const pcb = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 0.135)) (paper "A4")
    (layers (0 "F.Cu" signal) (37 "F.SilkS" user) (39 "F.Mask" user) (44 "Edge.Cuts" user))
    (setup
      (stackup
        (layer "F.SilkS" (type "Top Silk Screen"))
        (layer "F.Mask" (type "Top Solder Mask") (thickness 0.025) (material "Polyimide coverlay") (epsilon_r 3.4) (loss_tangent 0.004))
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "core") (thickness 0.05) (material "Polyimide") (epsilon_r 3.4))
        (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.025) (material "Polyimide coverlay"))
        (copper_finish "ENIG")
        (dielectric_constraints no)))
    (net 0 "") (net 1 "GND")
    (zone (net 1) (net_name "GND") (layers "*.Cu") (name "FlexGND") (connect_pads (clearance 0.2)) (min_thickness 0.2)
      (filled_areas_thickness no) (fill yes) (polygon (pts ${rectPts(2, 2, 28, 18)}))
      (filled_polygon (layer "F.Cu") (pts ${rectPts(2, 2, 28, 18)})))
    (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  const imp = importSet([file("flex1l.kicad_pcb", pcb)]);
  assert.ok(imp.board.stackup, "1-layer flex stackup preserved");
  assert.equal(imp.board.items.filter(i => i.kind === "polygon" && i.layer === "Bottom").length, 0, "no phantom Bottom copper polygon");
  const fab = F.build(imp.project, imp.board, {date});
  assert.ok(fab.files.some(f => f.name.endsWith(".GTL")), "Top Gerber generated");
  assert.ok(!fab.files.some(f => f.name.endsWith(".GBL")), "no phantom Bottom .GBL Gerber generated");
  const exp = K.exportBoard(imp.project, imp.board);
  assert.ok(!exp.content.includes('"B.Cu"'), "exported 1-layer board does not fabricate B.Cu");
  assert.match(exp.content, /\(layer "F\.Mask" \(type "Top Solder Mask"\) \(thickness 0\.025\) \(material "Polyimide coverlay"\) \(epsilon_r 3\.4\) \(loss_tangent 0\.004\)\)/);
  assert.match(exp.content, /\(layer "dielectric 1" \(type "core"\) \(thickness 0\.05\) \(material "Polyimide"\) \(epsilon_r 3\.4\)\)/, "no fabricated FR-4 loss_tangent on polyimide core");
  console.log("PASS 9: 1-layer flex stackup, no phantom Bottom pours/.GBL, mask df & dielectric df fidelity");
}

// 10. Concave custom pad (arc horseshoe) does not spawn a phantom 0.01x0.01 copper island in empty cavity.
{
  const pcb = boardShell(`
    (footprint "Lib:ArcPad" (layer "F.Cu") (at 15 15)
      (fp_text reference "E1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "ELEC" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd custom (at 0 0) (size 0.1 0.1) (layers "F.Cu" "F.Mask") (net 1 "GND")
        (options (clearance outline) (anchor circle))
        (primitives (gr_arc (start -1 0) (mid 0 -1) (end 1 0) (width 0.3)))))`);
  const imp1 = importSet([file("concave.kicad_pcb", pcb)]);
  // Find the horseshoe pad piece (detached from origin [0, 0]).
  const fp1 = imp1.defs.get(imp1.board.items.find(i => i.kind === "part").def).footprint;
  const arcPiece = fp1.pads.find(p => p.shape === "custom" && p.poly?.length > 4);
  assert.ok(arcPiece, "concave arc piece imported");
  // Place a fresh footprint with ONLY that concave horseshoe pad (no sourceAnchor, cavity at [0,0]).
  const p = A.project("Concave"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 30], [0, 30]];
  const def = {id: "d1", name: "Horse", prefix: "E", value: "E", symbol: {pins: [], shapes: []},
    footprint: {name: "Horse", shapes: [], pads: [{number: "1", x: 0, y: 0, w: arcPiece.w, h: arcPiece.h, shape: "custom",
      poly: arcPiece.poly.map(q => [q[0], q[1] - 0.5]), layer: "Top", drill: 0}]}};
  p.library.push(def);
  b.items.push({id: "e1", kind: "part", def: "d1", ref: "E1", value: "E", x: 15, y: 15, angle: 0, layer: "Top", pinNets: {1: "GND"}});
  const exp = K.exportBoard(p, b);
  const imp2 = reimportBoard(exp);
  const fp2 = imp2.defs.get(imp2.board.items.find(i => i.kind === "part").def).footprint;
  assert.equal(fp2.pads.length, 1, "concave custom pad does not spawn phantom disconnected anchor island");
  console.log("PASS 10: concave custom pad shifts anchor inside copper (no cavity island)");
}

// 11. Oblique non-plated mechanical slot does not fabricate phantom custom copper lands.
{
  const p = A.project("Slot"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.items.push({id: "s1", kind: "pad", number: "", x: 10, y: 10, w: 1.6, h: 0.8, drill: 0.8, slotLength: 1.6, slotAngle: 30, shape: "oval", angle: 15, layer: "Multi", plated: false});
  const exp = K.exportBoard(p, b);
  assert.ok(!exp.content.includes("gr_poly"), "bare oblique NPTH slot must not emit custom gr_poly copper");
  assert.match(exp.content, /\(pad "" np_thru_hole oval\b/);
  const imp = reimportBoard(exp);
  const freePad = imp.board.items.find(i => i.kind === "pad");
  assert.ok(freePad && freePad.plated === false && freePad.shape !== "custom", "re-imported oblique NPTH slot has no custom copper");
  console.log("PASS 11: oblique NPTH mechanical slot stays bare oval with zero copper lands");
}

// 12. Zero-length copper track segment (circular copper flash) preserved on KiCad export.
{
  const pcb = boardShell(`(segment (start 5 10) (end 5 10) (width 0.4) (layer "F.Cu") (net 1))`);
  const imp1 = importSet([file("dottrack.kicad_pcb", pcb)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  assert.match(exp1.content, /\(segment \(start 5 10\) \(end 5 10\) \(width 0\.4\)/);
  const imp2 = reimportBoard(exp1);
  assert.equal(imp2.board.items.filter(i => i.kind === "track").length, 1);
  console.log("PASS 12: zero-length copper track segment preserved");
}

// 13. Standalone .kicad_mod round-trip: inner KiCad 9 padstacks, backdrills, clearance, zone_connect,
//     remove_unused_layers, thermal overrides, die_length, explicit 0 margins, and bare NPTH *.Mask fixed-point.
{
  const mod9 = `(footprint "Test_Padstack"
    (version 20241229) (generator "pcbnew") (layer "F.Cu")
    (clearance 0.25) (zone_connect 2)
    (pad "1" thru_hole rect (at 0 0) (size 2 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")
      (clearance 0.35) (zone_connect 2) (remove_unused_layers) (keep_end_layers) (zone_layer_connections "In1.Cu")
      (thermal_bridge_width 0.35) (thermal_gap 0.25) (thermal_bridge_angle 45) (die_length 1.23)
      (padstack (mode front_inner_back) (layer "Inner" (shape circle) (size 1.2 1.2)) (layer "B.Cu" (shape oval) (size 2.2 1.8))))
    (pad "2" thru_hole circle (at 4 0) (size 1.8 1.8) (drill 0.8) (layers "*.Cu" "*.Mask")
      (padstack (mode custom) (layer "In1.Cu" (shape circle) (size 1.1 1.1)) (layer "In2.Cu" (shape rect) (size 1.3 1.3)) (layer "B.Cu" (shape circle) (size 1.9 1.9))))
    (pad "3" smd rect (at 8 0) (size 1 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (solder_mask_margin 0) (solder_paste_margin 0))
    (pad "" np_thru_hole circle (at 12 0) (size 0.7 0.7) (drill 0.7) (layers "*.Mask")))`;
  const r1 = LI.readFootprint(mod9, {file: "Test_Padstack.kicad_mod"});
  const p1 = r1.def.footprint.pads[0], p2 = r1.def.footprint.pads[1], p3 = r1.def.footprint.pads[2];
  assert.equal(p1.padStack["Inner 1"].shape, "round", "front_inner_back Inner padstack imported");
  assert.equal(p1.padStack["Inner 1"].w, 1.2);
  assert.equal(p2.padStack["Inner 2"].shape, "rect", "custom In2.Cu padstack imported");
  assert.equal(p1.clearance, 0.35);
  assert.equal(p1.zoneConnect, 2);
  assert.equal(p1.removeUnusedLayers, true);
  assert.equal(p1.thermalBridgeWidth, 0.35);
  assert.equal(p1.thermalGap, 0.25);
  assert.equal(p1.thermalBridgeAngle, 45);
  assert.equal(p1.dieLength, 1.23);
  assert.equal(p3.maskExpansion, 0);
  assert.equal(p3.pasteExpansion, 0);
  assert.equal(r1.def.footprint.clearance, 0.25);
  assert.equal(r1.def.footprint.zoneConnect, 2);
  const e1 = KL.exportFootprint(r1.def);
  const r2 = LI.readFootprint(e1.content, {file: "Test_Padstack.kicad_mod"});
  const e2 = KL.exportFootprint(r2.def);
  assert.equal(e2.content, e1.content, "standalone .kicad_mod fixed-point across padstacks, margins, thermal & bare NPTH");
  assert.equal(r2.def.footprint.pads[2].maskExpansion, 0, "explicit 0 mask margin survived .kicad_mod round-trip");
  assert.equal(r2.def.footprint.pads[2].pasteExpansion, 0, "explicit 0 paste margin survived .kicad_mod round-trip");
  console.log("PASS 13: standalone .kicad_mod KiCad 9 padstacks, electrical overrides, 0 margins & bare NPTH");
}

// 14. Multi-layer board without stored stackup preserves inner copper layers referenced only by padStack.
{
  const pcb = `(kicad_pcb (version 20241229) (generator "pcbnew") (paper "A4")
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 0 "") (net 1 "SIG")
    (via (at 10 10) (size 0.8) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)
      (padstack (mode custom) (layer "F.Cu" (size 0.8)) (layer "In1.Cu" (size 0.55)) (layer "In2.Cu" (size 0.65)) (layer "B.Cu" (size 0.9))))
    (gr_rect (start 0 0) (end 20 20) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  const imp1 = importSet([file("nostack4l.kicad_pcb", pcb)]);
  // Also test with doc.stackup explicitly cleared (Waffle-native board without stored stackup).
  delete imp1.board.stackup;
  const exp = K.exportBoard(imp1.project, imp1.board);
  assert.ok(exp.content.includes('"In1.Cu"') && exp.content.includes('"In2.Cu"'), "inner copper layers kept from padStack");
  const imp2 = reimportBoard(exp);
  const v = imp2.board.items.find(i => i.kind === "via");
  assert.equal(v.padStack["Inner 1"].diameter, 0.55);
  assert.equal(v.padStack["Inner 2"].diameter, 0.65);
  console.log("PASS 14: multi-layer board without stored stackup preserves inner padStack layers");
}

// 15. Standalone .kicad_sym: Library:Footprint prefix, pin alternates, zero-length pin angles, text_box, pin_names offset.
{
  const sym = `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor")
    (symbol "MCU_Test"
      (pin_names (offset 2.54))
      (in_bom yes) (on_board yes)
      (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
      (property "Value" "MCU_Test" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
      (property "Footprint" "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (property "Datasheet" "~" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (symbol "MCU_Test_0_1"
        (text_box "BOXED" (at -2 2 0) (size 4 2) (stroke (width 0.15) (type default)) (fill (type none)) (effects (font (size 1.27 1.27)))))
      (symbol "MCU_Test_1_1"
        (pin bidirectional line (at 0 2.54 270) (length 0) (name "PA0" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27))))
          (alternate "TIM2_CH1" output line) (alternate "ADC_IN0" input line))
        (pin input line (at 2.54 0 180) (length 0) (name "PA1" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27))))))))`;
  const parsed = LI.parseSymbols(sym, {file: "MCU.kicad_sym"});
  const libs = new Map([[parsed.library, parsed.entries.map(entry => ({entry, file: {name: "MCU.kicad_sym"}}))]]);
  const built = LI.buildLibraries(libs);
  const exp = KL.exportSymLib(built.symbols.map(s => s.def));
  assert.match(exp.content, /\(property "Footprint" "Package_SO:SOIC-8_3\.9x4\.9mm_P1\.27mm"/, "Library: prefix preserved");
  assert.match(exp.content, /\(alternate "TIM2_CH1" output line\)/, "alternate 1 exported");
  assert.match(exp.content, /\(alternate "ADC_IN0" input line\)/, "alternate 2 exported");
  assert.match(exp.content, /\(at 0 2\.54 270\) \(length 0\)/, "zero-length pin 270 deg preserved");
  assert.match(exp.content, /\(at 2\.54 0 180\) \(length 0\)/, "zero-length pin 180 deg preserved");
  assert.match(exp.content, /\(pin_names \(offset 2\.54\)\)/, "custom pin_names offset preserved");
  assert.match(exp.content, /"BOXED"/, "symbol text_box text preserved");
  console.log("PASS 15: .kicad_sym Footprint prefix, alternates, zero-length pin angles, text_box & pin_names offset");
}

// 16. KiCad 3D model colon-alias paths (:VAR:subdir/model.step) and r4/readModels overflow guard.
{
  assert.deepEqual(KR.modelPath(":CUSTOM_3D:pkg.3dshapes/part.step"), {file: "part.step", link: "${CUSTOM_3D}/pkg.3dshapes/part.step"});
  assert.ok(Number.isFinite(KR.r4(1e306)), "r4 does not overflow to Infinity");
  const mod = `(footprint "ModelTest" (version 20240108) (layer "F.Cu")
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))
    (model ":CUSTOM_3D:pkg.3dshapes/part.step" (offset (xyz 1e306 0 0)) (scale (xyz 1e306 1 1)) (rotate (xyz 0 0 1e306))))`;
  const r = LI.readFootprint(mod, {file: "ModelTest.kicad_mod"});
  const m = r.def.footprint.model3d;
  assert.equal(m.link, "${CUSTOM_3D}/pkg.3dshapes/part.step");
  assert.deepEqual(m.offset, [0, 0, 0], "extreme finite offset sanitized to finite 0");
  assert.deepEqual(m.rotation, [0, 0, 0], "extreme finite rotation sanitized to finite 0");
  assert.equal(m.scale, undefined, "extreme finite scale sanitized to default [1,1,1]");
  const exp = KL.exportFootprint(r.def);
  assert.match(exp.content, /\(model "\$\{CUSTOM_3D\}\/pkg\.3dshapes\/part\.step"/);
  console.log("PASS 16: 3D model colon-alias paths & extreme finite pose overflow guard");
}

// 17. Multi-body-style (De Morgan) schematic symbol + Waffle-native schematic/PCB first-cycle fixed-point.
{
  const sch = `(kicad_sch (version 20230121) (generator "eeschema") (uuid 00000000-0000-0000-0000-000000000001) (paper "A4")
    (lib_symbols
      (symbol "Lib:Gate" (pin_names (offset 0.508)) (in_bom yes) (on_board yes)
        (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
        (property "Value" "Gate" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
        (symbol "Gate_1_1"
          (pin input line (at -5.08 2.54 0) (length 2.54) (name "A" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
          (pin input line (at -5.08 -2.54 0) (length 2.54) (name "B" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
          (pin output line (at 5.08 0 180) (length 2.54) (name "Y" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27))))))
        (symbol "Gate_1_2"
          (pin input line (at -5.08 2.54 0) (length 2.54) (name "A" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
          (pin input line (at -5.08 0 0) (length 2.54) (name "B" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
          (pin output line (at 5.08 0 180) (length 2.54) (name "Y" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27))))))))
    (symbol (lib_id "Lib:Gate") (at 50.8 50.8 0) (unit 1) (in_bom yes) (on_board yes) (uuid 11111111-1111-4111-8111-111111111111)
      (property "Reference" "U1" (at 50.8 45.72 0) (effects (font (size 1.27 1.27))))
      (property "Value" "Gate" (at 50.8 55.88 0) (effects (font (size 1.27 1.27))))
      (pin "1" (uuid 22222222-2222-4222-8222-222222222221))
      (pin "2" (uuid 22222222-2222-4222-8222-222222222222))
      (pin "3" (uuid 22222222-2222-4222-8222-222222222223))))`;
  const imp1 = importSet([file("demorgan.kicad_sch", sch)]);
  // Also add a Waffle-native power port without kicadSourceId to verify first-cycle keyOf fixed-point.
  imp1.sheet.items.push({id: "pwr1", kind: "power", x: 63.5, y: 50.8, text: "+3V3", style: "bar", direction: 1});
  const e1 = KS.exportSheet(imp1.project, imp1.sheet);
  const imp2 = importSet([file("demorgan.kicad_sch", e1.content)]);
  const e2 = KS.exportSheet(imp2.project, imp2.sheet);
  assert.equal(e2.content, e1.content, "De Morgan symbol + native power port reach first-cycle .kicad_sch fixed-point");
  console.log("PASS 17: De Morgan symbol & Waffle-native schematic first-cycle fixed-point");
}

// 18. KiCad 4/5 board + multi-point footprint curve expansion + knockout text + empty gr_text + arc fixed-point.
{
  const pcb = `(kicad_pcb (version 20171130) (host pcbnew 5.1.9) (general (thickness 1.6)) (paper "A4")
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (39 "F.Mask" user) (44 "Edge.Cuts" user) (49 "F.Fab" user))
    (net 0 "") (net 1 "NET1")
    (module "Lib:CurveFP" (layer "F.Cu") (tstamp 5F77A78B) (at 15 15)
      (fp_text reference "R1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "10k" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (fp_curve (pts (xy -2 0) (xy -1 -1.5) (xy 1 -1.5) (xy 2 0)) (layer "F.SilkS") (width 0.12))
      (fp_text user "MARK" (at 0 3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_arc (start 0 0) (end 0.5 0) (angle 90) (layer "F.Fab") (width 0.1))
      (fp_arc (start 1 1) (end 1.4 1) (angle 360) (layer "F.SilkS") (width 0.1))
      (pad "1" smd rect (at -1 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 1 "NET1")))
    (gr_arc (start 12 5) (end 12.5 5) (angle 360) (layer "F.SilkS") (width 0.1))
    (gr_arc (start 13.9 9.5) (mid 14.656984 9.72615) (end 15.2 10.3) (layer "F.SilkS") (width 0.15))
    (gr_text "REV 1" (at 20 10) (layer "F.SilkS" knockout) (effects (font (size 1 1) (thickness 0.15))))
    (gr_text "" (at 20 12) (layer "Dwgs.User") (effects (font (size 1 1) (thickness 0.1))))
    (arc (start 10.123456 20.654321) (mid 11.5 20.68) (end 12.876544 20.654321) (width 0.2) (layer "F.Cu") (net 1))
    (gr_line (start 2 0) (end 38 0) (layer "Edge.Cuts") (width 0.05))
    (gr_arc (start 38 0) (mid 39.414214 0.585786) (end 40 2) (layer "Edge.Cuts") (width 0.05))
    (gr_line (start 40 2) (end 40 28) (layer "Edge.Cuts") (width 0.05))
    (gr_line (start 40 28) (end 0 28) (layer "Edge.Cuts") (width 0.05))
    (gr_line (start 0 28) (end 0 2) (layer "Edge.Cuts") (width 0.05))
    (gr_arc (start 0 2) (mid 0.585786 0.585786) (end 2 0) (layer "Edge.Cuts") (width 0.05)))`;
  const imp1 = importSet([file("legacy5.kicad_pcb", pcb)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  assert.match(exp1.content, /\(gr_text "REV 1"[^\n]*\(layer "F\.SilkS" knockout\)/, "knockout text kept as editable gr_text knockout");
  assert.match(exp1.content, /\(gr_text ""/, "empty gr_text preserved");
  assert.match(exp1.content, /\(fp_circle \(center 1 1\)/, "360-deg fp_arc exported as fp_circle instead of 48 fp_lines");
  assert.ok(!/gr_line.*F\.SilkS/.test(exp1.content), "360-deg gr_arc not shattered into 48 gr_lines");
  assert.equal(exp1.counts.arcs, 1, "shallow copper arc not shattered into straight chords");
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(exp2.content, exp1.content, "KiCad 5 board, expanded fp_curve, Edge.Cuts arcs, knockout & empty text reach fixed-point");
  console.log("PASS 18: KiCad 5 UUIDs, fp_curve expansion, knockout text, 360-deg arc, shallow arc & Edge.Cuts fixed-point");
}

// 19. Cross-format Eagle sourceFill:'pour' handoff exports filled KiCad zones and preserves narrow necks.
{
  const p = A.project("EagleHandoff"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.items.push(
    {id: "p1", kind: "pad", number: "1", x: 5, y: 10, w: 1.4, h: 1.4, shape: "round", drill: 0.7, layer: "Multi", net: "GND"},
    {id: "p2", kind: "pad", number: "2", x: 25, y: 10, w: 1.4, h: 1.4, shape: "round", drill: 0.7, layer: "Multi", net: "GND"},
    {id: "z1", kind: "polygon", layer: "Top", net: "GND", name: "EAGLE_GND", points: [[1, 1], [29, 1], [29, 19], [1, 19]], closed: true, pourIndex: 0, clearance: 0.2, connectStyle: "direct", removeDeadCopper: false}
  );
  b.pcbDrawing = {annotations: {}, sourceFill: "pour"};
  const exp = K.exportBoard(p, b);
  assert.ok(exp.counts.zoneFills >= 1, "Eagle sourceFill:'pour' board exports filled_polygon copper");
  assert.match(exp.content, /\(min_thickness 0\.01\)/, "Eagle pour without neckWidth does not inflate min_thickness to 0.25");
  const imp = reimportBoard(exp);
  assert.ok(imp.board.pcbDrawing?.pours?.length >= 1, "re-imported KiCad board retains poured copper");
  console.log("PASS 19: Eagle sourceFill:'pour' exports filled KiCad zones with preserved narrow min_thickness");
}

// 20. adoptRuleTransition signs once, and leaves unpoured powerPlanes only to a caller that fills them later (deferRepour: the editor as it opens a board).
{
  const p = A.project("PlaneRule"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  b.stackup = ST.preset(4);
  b.items.push(
    {id: "v1", kind: "via", x: 10, y: 15, diameter: 0.8, drill: 0.4, layer: "Multi", net: "GND"},
    {id: "v2", kind: "via", x: 20, y: 15, diameter: 0.8, drill: 0.4, layer: "Multi", net: "VCC"},
    {id: "top_pour", kind: "polygon", layer: "Top", net: "GND", name: "TopGND", points: [[1, 1], [39, 1], [39, 29], [1, 29]], closed: true, pourIndex: 0, clearance: 0.2, connectStyle: "direct", removeDeadCopper: false},
    {id: "plane_gnd", kind: "polygon", layer: "Inner 1", net: "GND", name: "GNDPlane", points: [[1, 1], [39, 1], [39, 29], [1, 29]], closed: true, pourIndex: 0, powerPlane: {sourceLayer: "PLANE1"}}
  );
  const defs = new Map();
  // Give TopGND a stored source fill, leave Inner 1 powerPlane unpoured (as Altium import does).
  PP.apply(b, defs, {project: p, only: ["top_pour"]});
  for (const r of b.pcbDrawing.pours) r.source = "altium";
  const adopt = (gap, options) => PP.adoptRuleTransition(b, defs, {project: p, ...options}, () => {
    const set = R.migrate(R.stored(b, p));
    set.list.find(r => r.type === "clearance").gap = gap;
    R.store(b, p, set);
  });
  const res = adopt(0.25, {deferRepour: true});
  assert.equal(res.repoured, 0, "a deferred fill pours nothing now");
  assert.equal(res.kept, 1, "stored positive pour re-certified under adopted rules");
  assert.ok(!b.pcbDrawing.pours.some(r => r.polygon === "plane_gnd"), "powerPlane remains unpoured for async plane evaluation");
  const now = adopt(0.3);
  assert.deepEqual([now.kept, now.repoured], [1, 1], "an import without the editor has no later fill: the plane is poured, the stored pour kept");
  assert.ok(b.pcbDrawing.pours.some(r => r.polygon === "plane_gnd"), "powerPlane is poured");
  console.log("PASS 20: adoptRuleTransition leaves unpoured powerPlanes to a deferred fill only, and reuses signatures");
}

// 21. island_removal_mode 2 emits explicit export diagnostic; padClearanceRules omits redundant single-predicate parens.
{
  const p = A.project("IslandAndPadRule"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.items.push({id: "z1", kind: "polygon", layer: "Top", net: "GND", name: "Z", points: [[2, 2], [28, 2], [28, 18], [2, 18]], closed: true, pourIndex: 0, removeDeadCopper: true, islandAreaThreshold: 5});
  const exp = K.exportBoard(p, b);
  assert.ok(exp.diagnostics.some(d => /island_removal_mode 2/.test(d)), "explicit diagnostic for islandAreaThreshold semantic difference");

  const pcb = boardShell(`
    (footprint "Lib:PadClr" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "10" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND") (clearance 0.35))
      (pad "11" smd rect (at 3 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND")))`);
  const imp = importSet([file("padclr.kicad_pcb", pcb)]);
  const padRule = R.stored(imp.board, imp.project).list.find(r => r.type === "clearance" && r.gap === 0.35);
  assert.equal(padRule.scope.source, 'pad where pin.number = "10" and component.designator = "U1"', "no redundant parens around single predicates");
  console.log("PASS 21: island_removal_mode 2 diagnostic & canonical padClearanceRules scope");
}

// 22. .kicad_dru bare-kind scope + (layer outer) builds valid query, and (layer "*") / (layer "*.Cu") wildcards work.
{
  const dru = `(version 1)
(rule "OuterViaGap"
  (layer outer)
  (condition "A.Type == 'Via'")
  (constraint clearance (min 0.28mm)))
(rule "OuterTrackGap"
  (layer outer)
  (condition "A.Type == 'Track'")
  (constraint clearance (min 0.25mm)))
(rule "AllCopperGap"
  (layer "*.Cu")
  (condition "A.Type == 'Pad'")
  (constraint clearance (min 0.3mm)))
(rule "StarLayerWidth"
  (layer "*")
  (constraint track_width (min 0.15mm) (opt 0.2mm)))
(rule "NoInnerOn2L"
  (layer inner)
  (constraint clearance (min 0.4mm)))`;
  const pcb = boardShell(`(segment (start 2 2) (end 10 2) (width 0.2) (layer "F.Cu") (net 1))`);
  const imp = importSet([file("dru-layers.kicad_pcb", pcb), file("dru-layers.kicad_dru", dru)]);
  const rules = R.stored(imp.board, imp.project);
  assert.doesNotThrow(() => R.validate(rules), "all imported .kicad_dru rules compile and validate cleanly");
  const outerVia = rules.list.find(r => r.name === "OuterViaGap");
  assert.equal(outerVia?.scope?.source, 'via where (on layer "Top" or on layer "Bottom")', "bare-kind scope combines with where, not bare and");
  const outerTrack = rules.list.find(r => r.name === "OuterTrackGap");
  assert.ok(outerTrack && /on layer "Top" or on layer "Bottom"/.test(outerTrack.scope.source) && WaffleDesignQueryParser.parse(outerTrack.scope.source).ok, "Track + outer layer builds valid query");
  const allCuPad = rules.list.find(r => r.name === "AllCopperGap");
  assert.ok(allCuPad && allCuPad.gap === 0.3, '(layer "*.Cu") wildcard accepted');
  const starWidth = rules.list.find(r => r.name === "StarLayerWidth");
  assert.ok(starWidth && starWidth.min === 0.15, '(layer "*") wildcard accepted');
  assert.ok(!rules.list.some(r => r.name === "NoInnerOn2L"), "(layer inner) on 2-layer board rejected cleanly");
  console.log("PASS 22: .kicad_dru bare-kind layer query syntax & wildcard layer clauses");
}

// 23. Waffle:BoardPad unwrap rewrites padsOf/connectOverrides, handles remove_unused_layers, and preserves clearance overrides.
{
  const p = A.project("FreePadRoundtrip"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.stackup = ST.preset(4);
  b.items.push(
    {id: "fp_free", kind: "pad", number: "1", x: 10, y: 10, w: 1.6, h: 1.6, shape: "round", drill: 0.8, layer: "Multi", net: "GND",
      stackMode: "full", padStack: {Top: {w: 1.6, h: 1.6}, "Inner 1": {w: 0, h: 0}, "Inner 2": {w: 0, h: 0}, Bottom: {w: 1.6, h: 1.6}}},
    {id: "z_top", kind: "polygon", layer: "Top", net: "GND", name: "TOP_GND", points: [[2, 2], [28, 2], [28, 18], [2, 18]], closed: true,
      pourIndex: 0, clearance: 0.2, connectStyle: "relief", connectOverrides: {fp_free: "direct"}}
  );
  const exp = K.exportBoard(p, b);
  assert.match(exp.content, /\(zone_connect 2\)/, "standalone pad direct connectOverride exported as zone_connect 2");
  assert.match(exp.content, /\(remove_unused_layers\)/, "standalone pad unused inner lands exported with remove_unused_layers");
  const imp = reimportBoard(exp);
  const freePad = imp.board.items.find(i => i.kind === "pad");
  const zTop = imp.board.items.find(i => i.kind === "polygon");
  assert.ok(freePad && !imp.board.items.some(i => i.kind === "part"), "standalone pad unwrapped cleanly");
  assert.equal(zTop.connectOverrides?.[freePad.id], "direct", "connectOverrides keyed by unwrapped freePad.id, not discarded part id");
  assert.equal(Object.keys(zTop.connectOverrides || {}).length, 1, "no dangling part-id connectOverrides entries");
  assert.equal(freePad.padStack?.["Inner 1"]?.w, 0, "remove_unused_layers applied to unwrapped standalone pad");
  assert.equal(freePad.padStack?.["Inner 2"]?.w, 0, "remove_unused_layers applied to Inner 2 of standalone pad");
  // A Waffle:BoardPad with explicit per-pad clearance keeps its wrapper so padClearanceRules does not silently drop it.
  const withClr = boardShell(`
    (footprint "Waffle:BoardPad" (layer "F.Cu") (at 10 10) (attr exclude_from_bom exclude_from_pos_files)
      (fp_text reference "ATR_PAD1" (at 0 -2) (layer "F.SilkS") hide (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "" (at 0 2) (layer "F.Fab") hide (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask") (net 1 "GND") (clearance 0.45)))`);
  const impClr = importSet([file("padclr-wrap.kicad_pcb", withClr)]);
  assert.ok(R.stored(impClr.board, impClr.project).list.some(r => r.type === "clearance" && r.gap === 0.45), "wrapped pad clearance override preserved");
  console.log("PASS 23: Waffle:BoardPad unwrap preserves connectOverrides, remove_unused_layers & clearance");
}

// 24. KiCad 10 name-only nets preserve routed and multi-pin unconnected-(...) nets while stripping isolated single pads.
{
  const pcb = boardShell(`
    (footprint "Lib:K10" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net "unconnected-(U1-Pad1)"))
      (pad "2" smd rect (at 2 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net "unconnected-(U1-Pad2)"))
      (pad "3" smd rect (at 4 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net "unconnected-(U1-Pad2)"))
      (pad "9" smd rect (at 6 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net "unconnected-(U1-Pad9)")))
    (segment (start 10 10) (end 10 14) (width 0.2) (layer "F.Cu") (net "unconnected-(U1-Pad1)"))
    (via (at 10 14) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "unconnected-(U1-Pad1)"))`,
    {version: 20260101, nets: ""});
  const imp = importSet([file("k10-unconn.kicad_pcb", pcb)]);
  const u1 = imp.board.items.find(i => i.kind === "part");
  const seg = imp.board.items.find(i => i.kind === "track");
  const via = imp.board.items.find(i => i.kind === "via");
  assert.equal(seg.net, "unconnected-(U1-Pad1)", "KiCad 10 name-only routed track keeps unconnected-(...) net");
  assert.equal(via.net, "unconnected-(U1-Pad1)", "KiCad 10 name-only routed via keeps unconnected-(...) net");
  assert.equal(u1.pinNets["2"], "unconnected-(U1-Pad2)", "KiCad 10 name-only multi-pin unconnected-(...) net kept");
  assert.equal(u1.pinNets["3"], "unconnected-(U1-Pad2)", "KiCad 10 name-only multi-pin unconnected-(...) net kept on pad 3");
  assert.equal(u1.pinNets["9"], undefined, "KiCad 10 isolated single-pad unconnected-(...) net stripped");
  console.log("PASS 24: KiCad 10 name-only routed & multi-pin unconnected-(...) nets preserved");
}

// 25. 1-layer B.Cu-only board without explicit (stackup ...) builds right-side-up [Dielectric, B.Cu, B.Mask].
{
  const pcb = boardShell(`(segment (start 2 2) (end 12 2) (width 0.25) (layer "B.Cu") (net 1))`,
    {layers: `(31 "B.Cu" signal) (38 "B.Mask" user) (44 "Edge.Cuts" user)`});
  const imp = importSet([file("bottom-only-1l.kicad_pcb", pcb)]);
  const sub = imp.board.stackup?.substacks?.[0];
  assert.ok(sub, "1-layer B.Cu-only board has substack");
  assert.deepEqual(sub.layers.map(l => l.type), ["Dielectric", "Signal", "Solder Mask"], "B.Cu-only stackup order is Dielectric -> B.Cu -> B.Mask");
  assert.equal(sub.layers[1].key, "Bottom");
  assert.equal(sub.layers[2].name, "Bottom Solder");
  const kStack = ST.kicad(imp.board, imp.defs);
  assert.deepEqual(kStack.copper.map(c => c[1]), ["B.Cu"]);
  const text = kStack.stackup.join("\n");
  assert.ok(text.indexOf('"dielectric 1"') < text.indexOf('"B.Cu"') && text.indexOf('"B.Cu"') < text.indexOf('"B.Mask"'), "WaffleStackup.kicad emits dielectric -> B.Cu -> B.Mask");
  assert.ok(!text.includes('"F.Mask"'), "no phantom F.Mask on B.Cu-only board");
  const exp = K.exportBoard(imp.project, imp.board);
  assert.ok(!exp.content.includes('(0 "F.Cu"'), "B.Cu-only export omits phantom F.Cu");
  console.log("PASS 25: 1-layer B.Cu-only defaultStackup and KiCad export order");
}

// 26. Bare NPTH pad with explicit maskExpansion:0 keeps solder_mask_margin when board pad_to_mask_clearance is non-zero.
{
  const p = A.project("BoardMaskMargin"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  b.items.push({id: "h1", kind: "pad", number: "", x: 10, y: 10, w: 0.7, h: 0.7, drill: 0.7, shape: "round", layer: "Multi", plated: false, maskExpansion: 0});
  const exp = K.exportBoard(p, b);
  assert.match(exp.content, /\(pad_to_mask_clearance 0\.1016\)/, "board non-zero mask clearance written");
  assert.match(exp.content, /\(pad "" np_thru_hole circle[^\n]*\(layers "\*\.Mask"\) \(solder_mask_margin 0\.000001\)/, "explicit 0 mask margin emitted so KiCad 8 does not inherit +0.1016 mm");
  // On a KiCad 9 board (modern), explicit 0 is written verbatim as (solder_mask_margin 0).
  b.items.push({id: "lbl", kind: "label", x: 15, y: 15, text: "KO", size: 1, width: 0.15, layer: "Silk", inverted: true});
  const exp9 = K.exportBoard(p, b);
  assert.match(exp9.content, /\(pad "" np_thru_hole circle[^\n]*\(layers "\*\.Mask"\) \(solder_mask_margin 0\)/, "KiCad 9 board emits exact (solder_mask_margin 0)");
  console.log("PASS 26: bare NPTH pad preserves explicit 0 solder_mask_margin against non-zero board clearance");
}

// 27. Board import audit honestly marks per-pad thermal relief overrides as approximated (round-trip only).
{
  const pcb = boardShell(`
    (footprint "Lib:Therm" (layer "F.Cu") (at 10 10)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND") (thermal_bridge_width 0.3) (thermal_gap 0.25) (thermal_bridge_angle 45)))`);
  const records = [];
  const add = (kind, status, source, reason, target) => records.push({kind, status, reason, target});
  const sink = {add, track: (k, s, ref, obj, why) => add(k, s, ref, why, obj), note: () => {}, reject: () => {}, produced: () => {}};
  const res = I.readSet([file("therm-audit.kicad_pcb", pcb)], {fidelity: sink});
  const padRec = records.find(r => r.kind === "pad");
  assert.equal(padRec?.status, "approximated", "board import marks per-pad thermal relief overrides as approximated");
  assert.match(padRec?.reason || "", /thermal relief overrides.*round-trip only/i);
  const pad = res[0].library[0].footprint.pads[0];
  assert.equal(pad.thermalBridgeWidth, 0.3, "thermalBridgeWidth still preserved for KiCad round-trip");
  console.log("PASS 27: board import audit honestly reports round-trip-only pad thermal overrides");
}

console.log("ALL 27 KiCad/pours/stackup systemic regression tests PASSED");
