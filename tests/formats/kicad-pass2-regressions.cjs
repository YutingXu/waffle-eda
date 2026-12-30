"use strict";
// Pass 2 systemic regression tests for KiCad PCB/PRO/DRU codecs.
// 100% synthetic designs; runs under both Node and JavaScriptCore (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const mem = new Map();
globalThis.localStorage ??= {
  getItem: k => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};
const {appFile, appFileFrom} = require("../support/app-source-paths.cjs");
const path = require("node:path"), appDir = path.join(__dirname, "../../app");
require("../../app/translator-worker-modules.js");
for (const name of WaffleTranslatorWorkerModules["import-formats"]) {
  if (name === "shared/encoding-crypto/vendor/cfb.min.js") globalThis.CFB = require(appFileFrom(appDir, name));
  else require(appFileFrom(appDir, name));
}
for (const m of [
  "model", "parts", "sch-objects", "hierarchy", "multichannel", "spatial",
  "board-shape", "board-shape-sources", "stackup", "rigid-flex", "flex-transfer",
  "viastack", "query", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "pcb-text-rich", "pcb-text", "pcb-draw",
  "teardrops", "zip", "bom", "variants", "part-body", "fab-outputs",
  "sexpr", "kicad-records", "kicad-copper", "kicad-footprint", "kicad-library-export",
  "kicad-export", "kicad-schematic", "library-import-kicad", "import-link",
  "import-formats", "import-kicad", "format-2-codec", "format-2-units",
  "format-2-values", "format-2-model", "drc", "drc-pours",
  "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translators"
]) require(appFile(m + ".js"));

const A = Waffle, S = WaffleSexpr, K = WaffleKiCad;
const I = WaffleImportFormats, PP = WafflePolygonPour, R = WaffleRules;
const F = WaffleFabOutputs, F2 = WaffleFormat2Model, enc = new TextEncoder();
const file = (name, text) => ({name, bytes: enc.encode(text)});
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));

function importSet(files) {
  const results = I.readSet(files);
  const p = A.project("SynthP2");
  p.documents = results.flatMap(r => r.documents || []);
  p.library = results.flatMap(r => r.library || []);
  WaffleImportLink.reconcile(p, p.documents);
  A.validate(p);
  return {
    project: p,
    board: p.documents.find(d => d.kind === "pcb"),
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
const fileOf = (out, ext) => out.files.find(f => f.name.endsWith(ext))?.content || "";
function f2RoundTrip(proj) {
  const f2 = F2.fromEditor(proj);
  const f2Files = new Map(f2.files.map(x => [x.path, WaffleFormat2.serialize(x.file)]));
  return F2.projectOfFiles(f2Files, f2.manifestPath);
}
const boardShell = (body, {
  version = 20241229,
  layers = `(0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (39 "F.Mask" user) (41 "B.Mask" user) (44 "Edge.Cuts" user) (49 "F.Fab" user) (47 "F.CrtYd" user) (46 "B.CrtYd" user) (48 "B.Fab" user)`,
  setup = "",
  nets = `(net 0 "") (net 1 "GND")`
} = {}) => `(kicad_pcb (version ${version}) (generator "pcbnew") (general (thickness 1.6)) (paper "A4")
  (layers ${layers})
  ${setup}
  ${nets}
  ${body}
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;

// 1. Bare NPTH pads never re-inject "*.Cu" on cycle 2 (non-zero board mask clearance & size < drill).
{
  const pcbA = boardShell(`
    (footprint "Lib:Holes" (layer "F.Cu") (at 15 15)
      (fp_text reference "H1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "Hole" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "" np_thru_hole circle (at 0 0) (size 0.7 0.7) (drill 0.7) (layers "*.Mask"))
      (pad "" np_thru_hole circle (at 5 0) (size 1.4 1.4) (drill 1.5) (layers "F&B.Cu" "*.Mask")))`, {
    version: 20221018,
    setup: `(setup (pad_to_mask_clearance 0.05))`
  });
  const imp1 = importSet([file("npth_a.kicad_pcb", pcbA)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  const pads1 = S.all(S.one(S.parse(exp1.content), "footprint"), "pad");
  const pads2 = S.all(S.one(S.parse(exp2.content), "footprint"), "pad");
  for (const pad of [...pads1, ...pads2]) {
    const layers = S.one(pad, "layers").slice(1);
    assert.ok(!layers.includes("*.Cu"), "bare NPTH must never gain *.Cu: " + JSON.stringify(layers));
    assert.deepEqual(layers, ["*.Mask"]);
  }
  assert.equal(exp2.content, exp1.content, "bare NPTH with non-zero board mask clearance & size < drill reaches cycle-1 fixed-point");

  const pcbB = boardShell(`
    (footprint "Lib:HoleSmall" (layer "F.Cu") (at 15 15)
      (fp_text reference "H2" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "M3" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.25) (layers "*.Cu" "*.Mask")))`, {
    version: 20221018,
    setup: `(setup (pad_to_mask_clearance 0))`
  });
  const iB1 = importSet([file("npth_b.kicad_pcb", pcbB)]);
  const eB1 = K.exportBoard(iB1.project, iB1.board);
  const iB2 = reimportBoard(eB1);
  const eB2 = K.exportBoard(iB2.project, iB2.board);
  assert.doesNotMatch(eB1.content, /\(layers "\*\.Cu" "\*\.Mask"\)/, "size < drill NPTH stripped to mask-only on export 1");
  assert.equal(eB2.content, eB1.content, "size < drill NPTH with 0 board clearance reaches cycle-1 fixed-point");
  console.log("PASS 1: bare NPTH never re-injects *.Cu and converges on cycle 1");
}

// 2. .kicad_dru (layer outer)/(layer inner)/(layer "In2.Cu") rules, NetClass diffPairsRouting & .kicad_pro priority stability.
{
  const pcb = boardShell(`
    (segment (start 5 5) (end 15 5) (width 0.2) (layer "F.Cu") (net 1))
    (segment (start 5 8) (end 15 8) (width 0.2) (layer "F.Cu") (net 2))
    (segment (start 5 11) (end 15 11) (width 0.2) (layer "In1.Cu") (net 3))
    (segment (start 5 14) (end 15 14) (width 0.2) (layer "In2.Cu") (net 4))`, {
    layers: `(0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)`,
    nets: `(net 0 "") (net 1 "DP_P") (net 2 "DP_N") (net 3 "SE_1") (net 4 "HS_1")`
  });
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_track_width: 0.1, min_clearance: 0.1}}},
    net_settings: {
      classes: [
        {name: "Default", clearance: 0.15, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3},
        {name: "DIFF_A", priority: 0, clearance: 0.15, track_width: 0.2, diff_pair_width: 0.2, diff_pair_gap: 0.3, nets: ["DP_P", "DP_N"]},
        {name: "SE_B", priority: 1, clearance: 0.15, track_width: 0.2, nets: ["SE_1"]},
        {name: "HS", priority: 2, clearance: 0.15, track_width: 0.18, nets: ["HS_1"]}
      ]
    }
  });
  const dru = `(version 1)
(rule "OuterWidth"
  (layer outer)
  (condition "A.NetClass == 'SE_B'")
  (constraint track_width (min 0.15mm) (opt 0.2mm) (max 0.2mm)))
(rule "InnerClr"
  (layer inner)
  (condition "A.NetClass == 'SE_B' || A.NetClass == 'DIFF_A'")
  (constraint clearance (opt 0.5mm)))
(rule "In2Only"
  (layer "In2.Cu")
  (condition "A.NetClass == 'HS'")
  (constraint track_width (opt 0.14mm)))
(rule "DiffGap"
  (condition "A.NetClass == 'DIFF_A'")
  (constraint diff_pair_gap (min 0.28mm) (opt 0.3mm) (max 0.32mm))
  (constraint diff_pair_uncoupled (max 2mm)))`;
  const imp1 = importSet([file("hs.kicad_pcb", pcb), file("hs.kicad_pro", pro), file("hs.kicad_dru", dru)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const dru1 = fileOf(exp1, ".kicad_dru"), pro1 = fileOf(exp1, ".kicad_pro");
  assert.match(dru1, /\(rule "OuterWidth"[\s\S]*?\(layer outer\)/, "OuterWidth preserves (layer outer)");
  assert.match(dru1, /\(rule "InnerClr"[\s\S]*?\(layer inner\)/, "InnerClr preserves (layer inner)");
  assert.match(dru1, /\(rule "In2Only"[\s\S]*?\(layer "In2\.Cu"\)/, "In2Only preserves (layer \"In2.Cu\")");
  assert.match(dru1, /\(rule "DiffGap"[\s\S]*?\(constraint diff_pair_gap \(min 0\.28mm\) \(opt 0\.3mm\) \(max 0\.32mm\)\)[\s\S]*?\(constraint diff_pair_uncoupled \(max 2mm\)\)/, "DiffGap preserves gap & uncoupled");
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  const dru2 = fileOf(exp2, ".kicad_dru"), pro2 = fileOf(exp2, ".kicad_pro");
  assert.equal(dru2, dru1, ".kicad_dru with layer outer/inner/In2.Cu and NetClass diffPairsRouting converges on cycle 1");
  assert.equal(pro2, pro1, ".kicad_pro class priorities and diff-pair settings converge on cycle 1");
  const diffClass = JSON.parse(pro2).net_settings.classes.find(c => c.name === "DIFF_A");
  assert.equal(diffClass.diff_pair_gap, 0.3, "DIFF_A diff_pair_gap does not collapse to default");
  assert.equal(diffClass.diff_pair_width, 0.2, "DIFF_A diff_pair_width preserved");
  console.log("PASS 2: .kicad_dru (layer outer/inner/InN.Cu), NetClass diffPairsRouting & .kicad_pro priority stability");
}

// 3. DRU diff_pair_gap pairs sibling track_width & .kicad_pro diff_pair_width/diff_pair_gap instead of min_track_width.
{
  const pcb = boardShell(`
    (segment (start 5 5) (end 15 5) (width 0.4) (layer "F.Cu") (net 1))
    (segment (start 5 7) (end 15 7) (width 0.4) (layer "F.Cu") (net 2))`, {
    nets: `(net 0 "") (net 1 "HS_P") (net 2 "HS_N")`
  });
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_track_width: 0.1, min_clearance: 0.1}}},
    net_settings: {
      classes: [
        {name: "Default", clearance: 0.15, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3},
        {name: "DIFF_HS", clearance: 0.2, track_width: 0.4, diff_pair_width: 0.4, diff_pair_gap: 0.8, nets: ["HS_P", "HS_N"]}
      ]
    }
  });
  const dru = `(version 1)
(rule "HS"
  (condition "A.NetClass == 'DIFF_HS'")
  (constraint track_width (min 0.4mm) (opt 0.4mm) (max 0.4mm))
  (constraint diff_pair_gap (min 0.8mm) (opt 0.8mm) (max 0.8mm)))`;
  const imp1 = importSet([file("dpw.kicad_pcb", pcb), file("dpw.kicad_pro", pro), file("dpw.kicad_dru", dru)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const c1 = JSON.parse(fileOf(exp1, ".kicad_pro")).net_settings.classes.find(c => c.name === "DIFF_HS");
  assert.equal(c1.diff_pair_width, 0.4, "diff_pair_width keeps 0.4 mm instead of collapsing to min_track_width 0.1 mm");
  assert.equal(c1.diff_pair_gap, 0.8, "diff_pair_gap keeps 0.8 mm");
  // Without .kicad_dru, .kicad_pro diff_pair_width/diff_pair_gap still round-trip without emitting spurious .kicad_dru rules.
  const impProOnly = importSet([file("dponly.kicad_pcb", pcb), file("dponly.kicad_pro", pro)]);
  const expProOnly = K.exportBoard(impProOnly.project, impProOnly.board);
  const cOnly = JSON.parse(fileOf(expProOnly, ".kicad_pro")).net_settings.classes.find(c => c.name === "DIFF_HS");
  assert.equal(cOnly.diff_pair_width, 0.4);
  assert.equal(cOnly.diff_pair_gap, 0.8);
  assert.doesNotMatch(fileOf(expProOnly, ".kicad_dru"), /diff_pair/, "net-class diff_pair settings alone emit no spurious diff_pair rule in .kicad_dru");
  console.log("PASS 3: DRU diff_pair_gap pairs sibling track_width and .kicad_pro diff_pair_width/gap");
}

// 4. DRU importer supports OR-ed netclass conditions for track_width/diff_pair_gap/via_diameter/hole_size plus diff_pair_uncoupled & skew.
{
  const pcb = boardShell(`
    (segment (start 5 5) (end 15 5) (width 0.16) (layer "F.Cu") (net 1))
    (segment (start 5 8) (end 15 8) (width 0.16) (layer "F.Cu") (net 2))`, {
    nets: `(net 0 "") (net 1 "N1") (net 2 "N2")`
  });
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_track_width: 0.1}}},
    net_settings: {
      classes: [
        {name: "Default", clearance: 0.15, track_width: 0.2},
        {name: "C1", clearance: 0.15, track_width: 0.2, nets: ["N1"]},
        {name: "C2", clearance: 0.15, track_width: 0.2, nets: ["N2"]}
      ]
    }
  });
  const dru = `(version 1)
(rule "Shared"
  (condition "(A.NetClass == 'C1' || A.NetClass == 'C2')")
  (constraint track_width (min 0.15mm) (opt 0.16mm) (max 0.2mm)))
(rule "Timing"
  (condition "A.NetClass == 'C1'")
  (constraint diff_pair_uncoupled (max 2mm))
  (constraint skew (max 1.5mm)))`;
  const imp1 = importSet([file("or_dru.kicad_pcb", pcb), file("or_dru.kicad_pro", pro), file("or_dru.kicad_dru", dru)]);
  const list = R.stored(imp1.board, imp1.project).list;
  assert.ok(list.some(r => r.type === "width" && r.min === 0.15 && r.preferred === 0.16 && r.max === 0.2), "OR-ed netclass track_width imported");
  assert.ok(list.some(r => r.type === "diffPairsRouting" && r.maxUncoupled === 2), "diff_pair_uncoupled imported");
  assert.ok(list.some(r => r.type === "matchedLengths" && r.tolerance === 1.5), "skew imported as matchedLengths");
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const dru1 = fileOf(exp1, ".kicad_dru");
  assert.match(dru1, /\(constraint track_width \(min 0\.15mm\) \(opt 0\.16mm\) \(max 0\.2mm\)\)/);
  assert.match(dru1, /\(constraint diff_pair_uncoupled \(max 2mm\)\)/);
  assert.match(dru1, /\(constraint skew \(max 1\.5mm\)\)/);
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(fileOf(exp2, ".kicad_dru"), dru1, "OR-ed width, diff_pair_uncoupled and skew reach cycle-1 fixed-point");
  console.log("PASS 4: DRU OR-ed netclass width, diff_pair_uncoupled & skew import and round-trip");
}

// 5. Direct WaffleKiCad.exportBoard without provenance (WaffleTranslators.import & Format 2 reload) keeps F.CrtYd/B.CrtYd & F.Fab/B.Fab.
{
  const pcb = boardShell(`
    (footprint "Lib:Pkg" (layer "F.Cu") (at 20 15)
      (fp_text reference "U1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "IC" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (fp_line (start -2 -2) (end 2 -2) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
      (fp_line (start 2 -2) (end 2 2) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
      (fp_line (start -1 -1) (end 1 -1) (stroke (width 0.1) (type solid)) (layer "F.Fab"))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "GND")))
    (gr_line (start 2 2) (end 8 2) (stroke (width 0.1) (type solid)) (layer "F.Fab"))
    (gr_line (start 2 4) (end 8 4) (stroke (width 0.05) (type solid)) (layer "B.CrtYd"))`);
  const translated = WaffleTranslators.import([file("courtyard.kicad_pcb", pcb)], {name: "Courtyard"});
  const proj = translated.model, board = proj.documents.find(d => d.kind === "pcb");
  assert.equal(board.sourceName, undefined, "WaffleTranslators.import strips transient sourceName");
  const direct = K.exportBoard(proj, board);
  assert.match(direct.content, /\(fp_line[^\n]*\(layer "F\.CrtYd"\)/, "direct exportBoard keeps footprint F.CrtYd without provenance");
  assert.match(direct.content, /\(fp_line[^\n]*\(layer "F\.Fab"\)/, "direct exportBoard keeps footprint F.Fab without provenance");
  assert.match(direct.content, /\(gr_line[^\n]*\(layer "F\.Fab"\)/, "direct exportBoard keeps board F.Fab without provenance");
  assert.match(direct.content, /\(gr_line[^\n]*\(layer "B\.CrtYd"\)/, "direct exportBoard keeps board B.CrtYd without provenance");
  // Also verify after Format 2 save/reload (which strips provenance too).
  const reloaded = f2RoundTrip(proj);
  const rBoard = reloaded.documents.find(d => d.kind === "pcb");
  const directF2 = K.exportBoard(reloaded, rBoard);
  assert.match(directF2.content, /\(fp_line[^\n]*\(layer "F\.CrtYd"\)/, "Format 2 reload keeps footprint F.CrtYd");
  assert.match(directF2.content, /\(gr_line[^\n]*\(layer "B\.CrtYd"\)/, "Format 2 reload keeps board B.CrtYd");
  console.log("PASS 5: direct WaffleKiCad.exportBoard preserves F.CrtYd/B.CrtYd/F.Fab without provenance or after Format 2");
}

// 6. Omitted pad_to_mask_clearance in KiCad (setup ...) uses KiCad's 0 mm default instead of Altium's +0.1016 mm.
{
  const pcb = boardShell(`
    (footprint "Lib:QFN" (layer "F.Cu") (at 15 15)
      (fp_text reference "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "QFN" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd rect (at -0.25 0) (size 0.25 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "GND"))
      (pad "2" smd rect (at 0.25 0) (size 0.25 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "GND")))`, {
    setup: `(setup (stackup (layer "F.Mask" (type "Top Solder Mask") (thickness 0.01)) (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "core") (thickness 1.51) (material "FR4")) (layer "B.Cu" (type "copper") (thickness 0.035)) (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.01))))`
  });
  const translated = WaffleTranslators.import([file("qfn.kicad_pcb", pcb)], {name: "QFN"});
  const proj = translated.model, board = proj.documents.find(d => d.kind === "pcb");
  const kExp = K.exportBoard(proj, board);
  assert.match(kExp.content, /\(pad_to_mask_clearance 0\)/, "exported KiCad writes (pad_to_mask_clearance 0) instead of 0.1016");
  const gts = F.build(proj, board, {date}).files.find(f => f.name.endsWith(".GTS")).content;
  assert.match(gts, /%ADD\d+R,0\.250*X0\.60*\*%/, "Gerber GTS flashes exact 0.25 x 0.60 mm mask aperture (0 mm expansion)");
  assert.doesNotMatch(gts, /0\.453200/, "Gerber GTS must not apply Altium +0.1016 mm mask expansion");
  console.log("PASS 6: omitted pad_to_mask_clearance defaults to 0 mm in Gerber GTS and KiCad export");
}

// 7. 1-layer flex KiCad export with opposite-side footprints keeps 1L (layers)+(stackup) and zero Dwgs.User duplication.
{
  // (a) B.Cu-only 1-layer board with a top-mounted through-hole connector.
  const pcbB = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 0.12)) (paper "A4")
  (layers (31 "B.Cu" signal) (38 "B.Mask" user) (37 "F.SilkS" user) (40 "Dwgs.User" user) (44 "Edge.Cuts" user))
  (setup
    (stackup
      (layer "dielectric 1" (type "core") (thickness 0.05) (material "Polyimide"))
      (layer "B.Cu" (type "copper") (thickness 0.035))
      (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.025) (material "Polyimide coverlay"))
      (copper_finish "ENIG"))
    (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "SIG")
  (footprint "Lib:TH" (layer "F.Cu") (at 10 10)
    (fp_text reference "J1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (fp_text value "Conn" (at 0 2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 1.0) (layers "*.Cu" "B.Mask") (net 1 "SIG")))
  (segment (start 10 10) (end 20 10) (width 0.3) (layer "B.Cu") (net 1))
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  let cur = importSet([file("flex1b.kicad_pcb", pcbB)]);
  const outsB = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const out = K.exportBoard(cur.project, cur.board);
    outsB.push(out.content);
    assert.ok(!out.content.includes('(0 "F.Cu"'), "B.Cu-only 1L cycle " + cycle + " omits F.Cu");
    assert.ok(out.content.includes('(31 "B.Cu"'), "B.Cu-only 1L cycle " + cycle + " keeps B.Cu");
    assert.ok(out.content.includes("(stackup"), "B.Cu-only 1L cycle " + cycle + " keeps 1L stackup");
    const tB = S.parse(out.content);
    assert.equal(S.all(tB, "gr_poly").length + S.all(tB, "gr_text").length, 0, "B.Cu-only 1L cycle " + cycle + " injects zero Dwgs.User outlines/text");
    cur = reimportBoard(out);
  }
  assert.equal(outsB[1], outsB[0], "B.Cu-only 1L reaches cycle-1 fixed-point");
  assert.equal(outsB[2], outsB[1], "B.Cu-only 1L stays fixed across 3 cycles");

  // (b) F.Cu-only 1-layer flex board with bottom-side bare NPTH mounting-hole footprint.
  const pcbF = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 0.12)) (paper "A4")
  (layers (0 "F.Cu" signal) (39 "F.Mask" user) (37 "F.SilkS" user) (40 "Dwgs.User" user) (44 "Edge.Cuts" user))
  (setup
    (stackup
      (layer "F.Mask" (type "Top Solder Mask") (thickness 0.025) (material "Polyimide coverlay"))
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.05) (material "Polyimide"))
      (copper_finish "ENIG"))
    (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "SIG")
  (footprint "Lib:Hole" (layer "B.Cu") (at 15 10)
    (fp_text reference "H1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (fp_text value "Hole" (at 0 2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (pad "" np_thru_hole circle (at 0 0) (size 2.0 2.0) (drill 2.0) (layers "*.Mask")))
  (segment (start 5 10) (end 12 10) (width 0.3) (layer "F.Cu") (net 1))
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  let curF = importSet([file("flex1f.kicad_pcb", pcbF)]);
  const outsF = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const out = K.exportBoard(curF.project, curF.board);
    outsF.push(out.content);
    assert.ok(!out.content.includes('(31 "B.Cu"'), "F.Cu-only 1L cycle " + cycle + " omits B.Cu");
    assert.ok(out.content.includes("(stackup"), "F.Cu-only 1L cycle " + cycle + " keeps 1L stackup");
    const tF = S.parse(out.content);
    assert.equal(S.all(tF, "gr_poly").length + S.all(tF, "gr_text").length, 0, "F.Cu-only 1L cycle " + cycle + " injects zero Dwgs.User outlines/text");
    curF = reimportBoard(out);
  }
  assert.equal(outsF[1], outsF[0]);
  assert.equal(outsF[2], outsF[1]);

  // (c) Real opposite-side copper on a 1L stackup must NOT emit contradictory 2L (layers) + 1L (stackup).
  const conflict = importSet([file("flex1f.kicad_pcb", pcbF)]);
  conflict.board.items.push({id: "bot-trk", kind: "track", layer: "Bottom", width: 0.2, net: "SIG", points: [[5, 15], [15, 15]]});
  const expConflict = K.exportBoard(conflict.project, conflict.board);
  assert.ok(expConflict.content.includes('(0 "F.Cu"') && expConflict.content.includes('(31 "B.Cu"'), "real opposite copper expands to 2L");
  assert.ok(!expConflict.content.includes("(stackup"), "2L header must never carry a contradictory 1L (stackup)");
  console.log("PASS 7: 1-layer flex export stays 1L with opposite-side footprints and never emits contradictory 2L+1L stackup");
}

// 8. Outer copper layers F.Cu and B.Cu preserve "power" (Plane) layer type on multi-layer boards.
{
  const pcb = boardShell(`
    (segment (start 5 5) (end 15 5) (width 0.2) (layer "In2.Cu") (net 1))`, {
    layers: `(0 "F.Cu" power) (1 "In1.Cu" power) (2 "In2.Cu" signal) (31 "B.Cu" power) (44 "Edge.Cuts" user)`,
    setup: `(setup (stackup
      (layer "F.Mask" (type "Top Solder Mask") (thickness 0.01))
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4"))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4"))
      (layer "In2.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 3" (type "prepreg") (thickness 0.2) (material "FR4"))
      (layer "B.Cu" (type "copper") (thickness 0.035))
      (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.01))))`
  });
  const imp1 = importSet([file("planes4.kicad_pcb", pcb)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  assert.match(exp1.content, /\(0 "F\.Cu" power\)/, "F.Cu exports as power");
  assert.match(exp1.content, /\(1 "In1\.Cu" power\)/, "In1.Cu exports as power");
  assert.match(exp1.content, /\(2 "In2\.Cu" signal\)/, "In2.Cu exports as signal");
  assert.match(exp1.content, /\(31 "B\.Cu" power\)/, "B.Cu exports as power");
  const imp2 = reimportBoard(exp1);
  const cuTypes = imp2.board.stackup.layers.filter(l => l.key).map(l => [l.key, l.type]);
  assert.deepEqual(cuTypes, [["Top", "Plane"], ["Inner 1", "Plane"], ["Inner 2", "Signal"], ["Bottom", "Plane"]]);
  console.log("PASS 8: outer copper layers F.Cu and B.Cu preserve power (Plane) layer type");
}

// 9. Board min_via_diameter > .kicad_dru via_diameter preserves .kicad_pro minimum and does not spuriously emit RoutingVias (Default).
{
  const pcb = boardShell(`(via (at 10 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))`);
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_via_diameter: 0.5, min_through_hole_diameter: 0.2}}},
    net_settings: {classes: [{name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.8, via_drill: 0.4}]}
  });
  const dru = `(version 1)
(rule "Minimum Via Diameter"
  (condition "A.Type == 'Via'")
  (constraint via_diameter (min 0.45mm)))
(rule "Minimum Via Hole Size"
  (condition "A.Type == 'Via'")
  (constraint hole_size (min 0.2mm)))`;
  const imp1 = importSet([file("via_min.kicad_pcb", pcb), file("via_min.kicad_pro", pro), file("via_min.kicad_dru", dru)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const pro1 = JSON.parse(fileOf(exp1, ".kicad_pro")), dru1 = fileOf(exp1, ".kicad_dru");
  assert.equal(pro1.board.design_settings.rules.min_via_diameter, 0.5, ".kicad_pro min_via_diameter stays 0.5 (not weakened to 0.45)");
  assert.match(dru1, /\(rule "Minimum Via Diameter"/, "Minimum Via Diameter kept in exp1.kicad_dru");
  assert.doesNotMatch(dru1, /RoutingVias \(Default\)/, "RoutingVias (Default) not spuriously emitted in exp1.kicad_dru");
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  const dru2 = fileOf(exp2, ".kicad_dru");
  assert.doesNotMatch(dru2, /RoutingVias \(Default\)/, "RoutingVias (Default) not spuriously emitted in exp2.kicad_dru");
  assert.equal(dru2, dru1, "via_diameter + hole_size .kicad_dru reaches cycle-1 fixed-point");
  assert.equal(fileOf(exp2, ".kicad_pro"), fileOf(exp1, ".kicad_pro"), "via_diameter .kicad_pro reaches cycle-1 fixed-point");
  console.log("PASS 9: board min_via_diameter preserved and RoutingVias (Default) not spuriously emitted");
}

// 10. fp_curve and gr_curve cubic Beziers preserve exact control points (Top, Bottom & Format 2) instead of exploding to 16 lines.
{
  const fpCurves = Array.from({length: 10}, (_, i) =>
    `(fp_curve (pts (xy ${-2 + i * 0.2} 0) (xy ${-1 + i * 0.2} -1.5) (xy ${1 + i * 0.2} -1.5) (xy ${2 + i * 0.2} 0)) (stroke (width 0.15) (type solid)) (layer "Dwgs.User"))`
  ).join("\n      ");
  const pcb = boardShell(`
    (footprint "Lib:BezierTop" (layer "F.Cu") (at 15 15)
      (fp_text reference "G1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "Art" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      ${fpCurves})
    (footprint "Lib:BezierBot" (layer "B.Cu") (at 25 15)
      (fp_text reference "G2" (at 0 -3) (layer "B.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "ArtB" (at 0 3) (layer "B.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (fp_curve (pts (xy -2 0) (xy -1 1.5) (xy 1 1.5) (xy 2 0)) (stroke (width 0.15) (type solid)) (layer "Dwgs.User")))
    (gr_curve (pts (xy 5 5) (xy 7 2) (xy 11 8) (xy 13 5)) (stroke (width 0.2) (type solid)) (layer "Dwgs.User"))`, {
    layers: `(0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user) (37 "F.SilkS" user) (40 "Dwgs.User" user) (44 "Edge.Cuts" user) (48 "B.Fab" user) (49 "F.Fab" user)`
  });
  const imp1 = importSet([file("curves.kicad_pcb", pcb)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const tree1 = S.parse(exp1.content);
  const fps1 = S.all(tree1, "footprint");
  assert.equal(S.all(fps1[0], "fp_curve").length, 10, "Top footprint preserves all 10 fp_curve records");
  assert.equal(S.all(fps1[0], "fp_line").length, 0, "Top footprint explodes 0 fp_curve into fp_line");
  assert.equal(S.all(fps1[1], "fp_curve").length, 1, "Bottom footprint preserves fp_curve under pcbMirror");
  assert.equal(S.all(tree1, "gr_curve").length, 1, "Board preserves gr_curve record");
  assert.equal(S.all(tree1, "gr_line").filter(l => S.val(l, "layer") === "Dwgs.User").length, 0, "Board explodes 0 gr_curve into gr_line");
  const grPts = S.all(S.one(S.one(tree1, "gr_curve"), "pts"), "xy").map(p => [+p[1], +p[2]]);
  assert.deepEqual(grPts, [[5, 5], [7, 2], [11, 8], [13, 5]], "gr_curve control points exact");
  // Format 2 round-trip preserves bezier controlPoints.
  const reloaded = f2RoundTrip(imp1.project);
  const expF2 = K.exportBoard(reloaded, reloaded.documents.find(d => d.kind === "pcb"));
  assert.equal(S.all(S.parse(expF2.content), "gr_curve").length, 1, "Format 2 preserves gr_curve");
  // Mutating sampled points falls back to lines safely.
  const mutated = structuredClone(imp1.project), mBoard = mutated.documents.find(d => d.kind === "pcb");
  mBoard.items.find(i => i.kind === "graphic" && i.bezier).points[5] = [9, 9];
  const expMut = K.exportBoard(mutated, mBoard);
  assert.equal(S.all(S.parse(expMut.content), "gr_curve").length, 0, "mutated curve falls back from gr_curve to gr_line");
  assert.ok(S.all(S.parse(expMut.content), "gr_line").filter(l => S.val(l, "layer") === "Dwgs.User").length >= 16);
  console.log("PASS 10: fp_curve and gr_curve preserve exact cubic Beziers through Top/Bottom and Format 2");
}

// 11. KiCad 10 net-assigned copper gr_poly stays native (gr_poly ... (net ...)) instead of clearance-eroding (zone ...).
{
  const pcb = boardShell(`
    (gr_poly (pts (xy 5 5) (xy 10 5) (xy 12 10) (xy 10 15) (xy 5 15) (xy 7 10)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu") (net "CH_0"))
    (gr_poly (pts (xy 10.15 5) (xy 15.15 5) (xy 17.15 10) (xy 15.15 15) (xy 10.15 15) (xy 12.15 10)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu") (net "CH_1"))`, {
    version: 20260206,
    nets: `(net 0 "") (net 1 "CH_0") (net 2 "CH_1")`
  });
  const imp1 = importSet([file("sensor10.kicad_pcb", pcb)]);
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const tree1 = S.parse(exp1.content);
  assert.equal(+S.val(tree1, "version"), 20260206, "netted copper gr_poly exports KiCad 10 version");
  assert.equal(S.all(tree1, "zone").length, 0, "netted copper gr_poly does not downgrade to clearance-retracting zone");
  const polys = S.all(tree1, "gr_poly");
  assert.equal(polys.length, 2, "both netted copper gr_poly polygons preserved");
  assert.ok(polys.every(p => S.one(p, "net") != null), "both gr_poly retain (net ...)");
  const imp2 = reimportBoard(exp1);
  assert.equal(imp2.board.items.filter(i => i.kind === "polygon").length, 0, "re-imported board has 0 phantom polygon pours");
  PP.apply(imp2.board, imp2.defs, {project: imp2.project});
  assert.equal((imp2.board.pcbDrawing?.pours || []).length, 0, "repour creates 0 eroded zones from fixed copper electrodes");
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(exp2.content, exp1.content, "KiCad 10 netted copper gr_poly reaches cycle-1 fixed-point");
  console.log("PASS 11: KiCad 10 net-assigned copper gr_poly preserved natively without zone erosion");
}

// 12. Standalone free board pad (Waffle:BoardPad) preserves kicadSourceId across KiCad round-trips.
{
  const p = A.project("FreePad"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [0, 20], [30, 20], [30, 0]];
  b.items.push({id: "fp1", kind: "pad", number: "1", x: 10, y: 10, w: 1.5, h: 1.5, drill: 0.8, shape: "round", layer: "Multi", plated: true, net: "N1"});
  const exp1 = K.exportBoard(p, b);
  const imp2 = reimportBoard(exp1);
  const freePad = imp2.board.items.find(i => i.kind === "pad");
  assert.ok(freePad?.kicadSourceId, "unwrapped free pad retains kicadSourceId");
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  const fpStamps = text => [...text.match(/\(footprint "Waffle:BoardPad"[\s\S]*?\n  \)/)[0].matchAll(/\(tstamp ([^)]+)\)/g)].map(m => m[1]);
  assert.deepEqual(fpStamps(exp2.content), fpStamps(exp1.content), "all 4 Waffle:BoardPad UUIDs match across round-trips");
  assert.equal(exp2.content, exp1.content, "standalone free pad keeps identical wrapper/ref/value/pad UUIDs across round-trips");
  console.log("PASS 12: standalone free board pad retains deterministic UUIDs across KiCad round-trips");
}

// 13. Board-level gr_text rotation angle 360 normalizes to 0 on import for cycle-1 fixed-point.
{
  const pcb = boardShell(`(gr_text "REV1" (at 10 10 360) (layer "B.SilkS") (effects (font (size 1 1) (thickness 0.15))))`, {
    layers: `(0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user) (37 "F.SilkS" user) (44 "Edge.Cuts" user)`
  });
  const imp1 = importSet([file("rot360.kicad_pcb", pcb)]);
  const lbl = imp1.board.items.find(i => i.kind === "label");
  assert.equal(lbl.angle, 0, "gr_text angle 360 normalizes to 0 on import");
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  assert.match(exp1.content, /\(gr_text "REV1" \(at 10 10\) \(layer "B\.SilkS"\)/, "export 1 omits zero angle cleanly");
  const imp2 = reimportBoard(exp1);
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(exp2.content, exp1.content, "gr_text angle 360 reaches cycle-1 fixed-point");
  console.log("PASS 13: board-level gr_text angle 360 normalizes on import for cycle-1 fixed-point");
}

// 14. Omitted pad_to_mask_clearance registers importer-supplied 0 mm rules so usedRule skips them, while explicit 0 counts as source-provided.
{
  const classic = `(kicad_pcb (version 20211014) (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
    (net_class "Default" "" (clearance 0.2))
    (segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu")))`;
  const impOmitted = WaffleTranslators.import([file("omit.kicad_pcb", classic)], {name: "Omit"});
  const usedOmit = WaffleTranslatorProvenance.usedRule(impOmitted.model, impOmitted.provenance);
  const omitDoc = impOmitted.model.documents.find(d => d.kind === "pcb");
  const maskOmit = R.effective(omitDoc, impOmitted.model).list.find(r => r.type === "solderMask");
  assert.equal(maskOmit.expansion, 0, "omitted pad_to_mask_clearance still sets 0 mm expansion");
  assert.equal(usedOmit(omitDoc, maskOmit), false, "omitted 0 mm solderMask default is registered as importer-supplied, not source-authored");

  const withExplicitZero = classic.replace('(net_class', '(setup (pad_to_mask_clearance 0)) (net_class');
  const impExplicit = WaffleTranslators.import([file("explicit.kicad_pcb", withExplicitZero)], {name: "Explicit"});
  const usedExp = WaffleTranslatorProvenance.usedRule(impExplicit.model, impExplicit.provenance);
  const expDoc = impExplicit.model.documents.find(d => d.kind === "pcb");
  const maskExp = R.effective(expDoc, impExplicit.model).list.find(r => r.type === "solderMask");
  assert.equal(maskExp.expansion, 0);
  assert.equal(usedExp(expDoc, maskExp), true, "explicit (pad_to_mask_clearance 0) counts as source-provided");
  console.log("PASS 14: omitted pad_to_mask_clearance registered via importerRules while explicit 0 stays source-authored");
}

// 15. Bare NPTH pads inherit non-zero board pad_to_mask_clearance on re-import and converge on cycle 1.
{
  const pcb = boardShell(`
    (footprint "Lib:NpthMask" (layer "F.Cu") (at 15 15)
      (fp_text reference "H1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value "M2" (at 0 3) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
      (pad "" np_thru_hole circle (at 0 0) (size 1.0 1.0) (drill 1.0) (layers "*.Cu" "*.Mask"))
      (pad "" np_thru_hole circle (at 4 0) (size 1.0 1.0) (drill 1.0) (layers "*.Mask") (solder_mask_margin 0.05))
      (pad "" np_thru_hole circle (at 8 0) (size 1.0 1.0) (drill 1.0) (layers "*.Mask"))
      (pad "" np_thru_hole circle (at 12 0) (size 1.0 1.0) (drill 1.0) (layers "*.Mask") (solder_mask_margin 0.000001)))`, {
    version: 20221018,
    setup: `(setup (pad_to_mask_clearance 0.05))`
  });
  const imp1 = importSet([file("npth_inherit.kicad_pcb", pcb)]);
  const padsOf = imp => imp.project.library[0].footprint.pads;
  assert.deepEqual(padsOf(imp1).map(p => p.maskExpansion), [0.05, 0.05, 0, 0], "copper NPTH inherits 0.05 board mask clearance while mask-only NPTH keeps its own margin (and 1nm sentinel -> 0)");
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const imp2 = reimportBoard(exp1);
  assert.deepEqual(padsOf(imp2).map(p => p.maskExpansion), [0.05, 0.05, 0, 0], "cycle-2 re-import keeps exact 0.05 / 0 mask expansions without shrinking or inflating");
  const exp2 = K.exportBoard(imp2.project, imp2.board);
  assert.equal(exp2.content, exp1.content, "bare NPTH with inherited & explicit board-matching mask clearance reaches cycle-1 fixed-point");
  console.log("PASS 15: bare NPTH mask margin semantics match KiCad and converge on cycle 1");
}

// 16. Default net class diff_pair_width and diff_pair_gap round-trip in .kicad_pro without emitting .kicad_dru clutter.
{
  const pcb = boardShell(`(segment (start 5 5) (end 15 5) (width 0.25) (layer "F.Cu") (net 1))`);
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_track_width: 0.1, min_clearance: 0.1}}},
    net_settings: {
      classes: [{name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3, diff_pair_width: 0.28, diff_pair_gap: 0.35}]
    }
  });
  const imp1 = importSet([file("def_dp.kicad_pcb", pcb), file("def_dp.kicad_pro", pro)]);
  const defDp = R.stored(imp1.board, imp1.project).list.find(r => r.type === "diffPairsRouting" && r.scope?.source === "object");
  assert.ok(defDp && defDp.widthPreferred === 0.28 && defDp.gapPreferred === 0.35, "Default class diff_pair_width & diff_pair_gap preserved");
  const exp1 = K.exportBoard(imp1.project, imp1.board);
  const defOut = JSON.parse(fileOf(exp1, ".kicad_pro")).net_settings.classes.find(c => c.name === "Default");
  assert.equal(defOut.diff_pair_width, 0.28);
  assert.equal(defOut.diff_pair_gap, 0.35);
  assert.doesNotMatch(fileOf(exp1, ".kicad_dru"), /diff_pair/, "Default diff_pair settings emit no spurious .kicad_dru rule");
  console.log("PASS 16: Default net class diff_pair_width and diff_pair_gap preserved across round-trip");
}

// 17. Pairless board diffPairsRouting rules never silently drop non-class or stricter-width rules as 'kept'.
{
  const p = A.project("PairlessCheck"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [0, 20], [30, 20], [30, 0]];
  b.items.push({id: "t1", kind: "track", layer: "Top", net: "NET_A", width: 0.2, points: [[5, 5], [15, 5]]});
  const Q = WaffleDesignQueryRecord, rules = R.create();
  rules.netClasses = {HS: ["NET_A"]};
  rules.list = [
    {id: "w-all", type: "width", name: "AllWidth", comment: "", enabled: true, priority: 10, scope: Q.create("object"), min: 0.1, preferred: 0.2, max: null},
    {id: "dp-net", type: "diffPairsRouting", name: "NetDP", comment: "", enabled: true, priority: 1, scope: Q.selector("net", "NET_A"), widthMin: 0.2, widthPreferred: 0.25, widthMax: null, gapMin: 0, gapPreferred: null, gapMax: 1000, maxUncoupled: null, layers: {}},
    {id: "dp-cls-strict", type: "diffPairsRouting", name: "StrictClassDP", comment: "", enabled: true, priority: 2, scope: Q.selector("netclass", "HS"), widthMin: 0.25, widthPreferred: 0.3, widthMax: null, gapMin: 0, gapPreferred: null, gapMax: 1000, maxUncoupled: null, layers: {}},
    {id: "dp-cls-gap-wmax", type: "diffPairsRouting", name: "GapAndMaxW", comment: "", enabled: true, priority: 3, scope: Q.selector("netclass", "HS"), widthMin: 0.25, widthPreferred: 0.3, widthMax: 0.35, gapMin: 0.2, gapPreferred: 0.25, gapMax: 0.3, maxUncoupled: null, layers: {}}
  ];
  R.store(b, p, rules);
  const events = [];
  const obs = {
    diagnostics: add => add,
    items: (_d, list) => list,
    observed: (_d, r, kind, status, reason) => events.push({id: r?.id, kind, status, reason})
  };
  const exp = K.exportBoard(p, b, obs);
  assert.equal(events.find(e => e.id === "dp-net")?.status, "dropped", "net-scoped diffPairsRouting on pairless board is dropped, never kept");
  assert.equal(events.find(e => e.id === "dp-cls-strict")?.status, "dropped", "stricter widthMin netclass diffPairsRouting without gap is dropped");
  assert.equal(events.find(e => e.id === "dp-cls-gap-wmax")?.status, "approximated", "stripped non-trivial track_width bounds on gap rule reported as approximated");
  assert.ok(exp.diagnostics.some(m => /track width bounds were omitted/i.test(m)), "export diagnostics explain omitted pair width bounds");
  console.log("PASS 17: pairless diffPairsRouting rules accurately diagnose dropped and approximated width constraints");
}

// 18. Negated and OR-ed netclass DRU width rules without opt do not inherit a negated/unrelated class's preferred width.
{
  const pcb = boardShell(`
    (segment (start 5 5) (end 15 5) (width 0.2) (layer "F.Cu") (net 1))
    (segment (start 5 8) (end 15 8) (width 0.2) (layer "F.Cu") (net 2))`, {
    nets: `(net 0 "") (net 1 "VDD") (net 2 "SIG")`
  });
  const pro = JSON.stringify({
    board: {design_settings: {rules: {min_track_width: 0.1}}},
    net_settings: {
      classes: [
        {name: "Default", clearance: 0.15, track_width: 0.2},
        {name: "PWR", clearance: 0.2, track_width: 0.8, nets: ["VDD"]},
        {name: "FAST", clearance: 0.15, track_width: 0.35, nets: ["SIG"]}
      ]
    }
  });
  const dru = `(version 1)
(rule "NonPower"
  (condition "!(A.NetClass == 'PWR')")
  (constraint track_width (min 0.15mm)))
(rule "OrClasses"
  (condition "(A.NetClass == 'PWR' || A.NetClass == 'FAST')")
  (constraint track_width (min 0.12mm)))`;
  const imp = importSet([file("neg_cls.kicad_pcb", pcb), file("neg_cls.kicad_pro", pro), file("neg_cls.kicad_dru", dru)]);
  const list = R.stored(imp.board, imp.project).list;
  const nonPower = list.find(r => r.name === "NonPower");
  const orClasses = list.find(r => r.name === "OrClasses");
  assert.equal(nonPower.preferred, 0.2, "negated !(A.NetClass == 'PWR') inherits Default 0.2 mm, not PWR 0.8 mm");
  assert.equal(orClasses.preferred, 0.2, "OR-ed netclass width without opt falls back to Default 0.2 mm");
  console.log("PASS 18: negated and OR-ed netclass DRU width rules fall back to Default preferred width");
}

console.log("ALL 18 Pass 2 KiCad systemic regression tests PASSED");
