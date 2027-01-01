"use strict";
// The KiCad census rules (tests/e2e/census-kicad.cjs) can fail. Each case imports a vendored KiCad
// design, breaks one held value in the model or one Import Report reason or note, and expects the
// row that accounts for it to turn from passing to lost. It also verifies that unrelated
// report reasons (including near-miss named() fallbacks) and unmapped kicad_pro entries fail.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const Census = require("../e2e/census-kicad.cjs");
const {references} = require("../e2e/census-report.cjs");

const FIXTURES = Object.fromEntries(Census.FIXTURES.map(f => [f.id, f.files.map(p => ({name: path.basename(p), bytes: new Uint8Array(fs.readFileSync(path.join(root, p)))}))]));
const entriesOf = Object.fromEntries(Object.entries(FIXTURES).map(([id, files]) => [id, Census.census(files)]));
const imported = Object.fromEntries(Object.entries(FIXTURES).map(([id, files]) => [id, WaffleTranslators.import(files, {name: id, source_rules: "use"})]));
const rowsOf = (id, result, customEntries) => new Map(Census.account(customEntries || entriesOf[id], result).map(r => [r.id, r]));
const clone = v => JSON.parse(JSON.stringify(v));

const pcb = m => m.documents.find(d => d.kind === "pcb");
const part = (m, ref) => pcb(m).items.find(i => i.kind === "part" && i.ref === ref);
const footprint = (m, ref) => m.library.find(d => d.id === part(m, ref).def).footprint;
const padOf = (m, ref, num) => footprint(m, ref).pads.find(p => String(p.number) === String(num));
// A footprint of a library fixture, its pad of a number, and its shapes of a kind.
const own = (m, name) => m.library.find(d => d.footprint?.name === name).footprint;
const pad = (m, name, num, n = 0) => own(m, name).pads.filter(p => String(p.number) === String(num))[n];
const shapes = (m, name, kind, test = () => true) => own(m, name).shapes.filter(s => s.kind === kind && test(s));
const label = (m, ref, field) => [...part(m, ref).boardLabels || [], ...part(m, ref).hiddenBoardLabels || []].find(l => l.field === field);

// Rewrite or drop matching Import Report reference reasons and import notes.
function rewriteReport(result, pattern, replacement = "") {
  for (const row of result.report?.kinds || []) {
    if (!row.references) continue;
    // Unpack grouped references if needed before mutating reasons.
    const refs = references(row);
    let touched = false;
    for (const r of refs) {
      if (pattern.test(r.reason || "")) {
        if (replacement === null) r.status = "kept";
        r.reason = replacement || "";
        touched = true;
      }
    }
    if (touched) {
      row.references = refs.map(({file, object, ...rest}) => ({...rest, source: {file, object}}));
    }
  }
  const keep = t => !pattern.test(t);
  if (result.report?.notes) result.report.notes = result.report.notes.filter(keep);
  if (result.model.importNotes) result.model.importNotes = result.model.importNotes.filter(keep);
  for (const d of result.model.documents) if (d.notes) d.notes = d.notes.filter(keep);
}

const CASES = [
  // held: the model's own fields
  ["kicad-census", "general.thickness", m => { pcb(m).thickness += 0.2; }],
  ["kicad-census", "setup.pad_to_mask_clearance", m => { m.rules.list.find(r => r.type === "solderMask" && r.scope?.source === "object").expansion += 0.05; }],
  ["kicad-census", "setup.pad_to_paste_clearance", m => { m.rules.list.find(r => r.type === "pasteMask" && r.scope?.source === "object").expansion -= 0.05; }],
  ["kicad-census", "setup/stackup/layer.thickness", m => { pcb(m).stackup.layers.find(l => l.key === "Top").thickness += 0.01; }],
  ["kicad-census", "setup/stackup/layer.epsilon_r", m => { pcb(m).stackup.layers.find(l => l.dk != null).dk += 0.5; }],
  ["kicad-census", "setup/stackup/layer.color", m => { pcb(m).stackup.layers.findLast(l => l.type === "Solder Mask").color = "#1f7a3d"; }],
  ["kicad-census", "setup/stackup/layer.color", m => { delete pcb(m).stackup.layers.findLast(l => l.type === "Overlay").color; }],
  ["kicad-census", "setup/stackup.copper_finish", m => { const s = pcb(m).stackup; s.layers = s.layers.filter(l => l.type !== "Surface Finish"); }],
  ["kicad-census", "footprint.at", m => { part(m, "U1").x += 0.5; }],
  ["kicad-census", "footprint.locked", m => { delete part(m, "U1").locked; }],
  ["kicad-census", "footprint.layer", m => { part(m, "U1").layer = "Bottom"; }],
  ["kicad-census", "footprint.descr", m => { m.library.find(d => d.id === part(m, "U1").def).description = "changed"; }],
  ["kicad-census", "footprint.tags", m => { delete m.library.find(d => d.id === part(m, "U1").def).parameters.Keywords; }],
  ["kicad-census", "footprint.net_tie_pad_groups", m => { delete footprint(m, "NT1").netTieGroups; }],
  ["kicad-census", "footprint/pad.drill.offset", m => { padOf(m, "U1", "7").padStack.Mid.y += 0.05; }],
  ["kicad-census", "footprint/pad.primitives", m => { const pad = padOf(m, "U1", "5"); pad.poly = [[-.2, -.2], [.2, -.2], [.2, .2], [-.2, .2]]; }],
  ["kicad-census", "footprint/pad.solder_paste_margin_ratio", m => { footprint(m, "U1").pads.find(p => p.layer === "Top paste" && p.shape === "roundrect").h += 0.02; }],
  ["kicad-census", "footprint.attr.dnp", m => { for (const p of pcb(m).items) delete p.dnp; }],
  ["kicad-census", "footprint.attr.exclude_from_bom", m => { for (const p of pcb(m).items) delete p.excludeFromBOM; }],
  ["kicad-census", "footprint/property.value", m => { part(m, "U1").value = "CHANGED"; }],
  ["kicad-census", "footprint/property.at", m => { label(m, "U1", "ref").at[0] += 1; }],
  ["kicad-census", "footprint/pad.at", m => { padOf(m, "U1", 2).angle = (padOf(m, "U1", 2).angle || 0) + 15; }],
  ["kicad-census", "footprint/pad.size", m => { padOf(m, "U1", 1).w += 0.2; }],
  ["kicad-census", "footprint/pad.drill", m => { padOf(m, "J1", 1).drill += 0.1; }],
  ["kicad-census", "footprint/pad.net", m => { part(m, "U1").pinNets["1"] = "WRONG_NET"; }],
  ["kicad-census", "footprint/pad.roundrect_rratio", m => { padOf(m, "U1", 1).roundrectRadiusRatio = 0.05; }],
  ["kicad-census", "footprint/pad.solder_mask_margin", m => { padOf(m, "U1", 1).maskExpansion += 0.05; }],
  ["kicad-census", "footprint/pad.remove_unused_layers", m => { padOf(m, "U1", 6).padStack["Inner 2"] = {w: 1.2, h: 1.2}; }],
  ["kicad-census", "footprint/pad.keep_end_layers", m => { padOf(m, "U1", 6).padStack.Bottom = {w: 0, h: 0}; }],
  ["kicad-census", "footprint/pad.zone_layer_connections", m => { padOf(m, "U1", 6).padStack["Inner 1"] = {w: 0, h: 0}; }],
  ["kicad-census", "segment.start", m => { pcb(m).items.find(i => i.kind === "track" && !i.arc).points[0][0] += 0.5; }],
  ["kicad-census", "segment.width", m => { pcb(m).items.find(i => i.kind === "track" && !i.arc).width += 0.1; }],
  ["kicad-census", "segment.layer", m => { pcb(m).items.find(i => i.kind === "track" && !i.arc).layer = "Inner 1"; }],
  ["kicad-census", "segment.net", m => { pcb(m).items.find(i => i.kind === "track" && i.net).net = "WRONG"; }],
  ["kicad-census", "segment.locked", m => { for (const i of pcb(m).items) if (i.kind === "track") delete i.locked; }],
  ["kicad-census", "via.at", m => { pcb(m).items.find(i => i.kind === "via").x += 0.5; }],
  ["kicad-census", "via.size", m => { pcb(m).items.find(i => i.kind === "via").diameter += 0.2; }],
  ["kicad-census", "via.drill", m => { pcb(m).items.find(i => i.kind === "via").drill += 0.1; }],
  ["kicad-census", "via.layers", m => { pcb(m).items.find(i => i.kind === "via" && i.fromLayer).toLayer = "Bottom"; }],
  ["kicad-census", "via.net", m => { pcb(m).items.find(i => i.kind === "via" && i.net).net = "WRONG"; }],
  ["kicad-census", "via.locked", m => { for (const i of pcb(m).items) if (i.kind === "via") delete i.locked; }],
  ["kicad-census", "via.remove_unused_layers", m => { pcb(m).items.find(i => i.kind === "via" && i.padStack).padStack["Inner 2"].diameter = 0.8; }],
  ["kicad-census", "via.keep_end_layers", m => { pcb(m).items.find(i => i.kind === "via" && i.padStack).padStack.Bottom.diameter = 0; }],
  ["kicad-census", "via.zone_layer_connections", m => { pcb(m).items.find(i => i.kind === "via" && i.padStack).padStack["Inner 1"].diameter = 0; }],
  ["kicad-census", "arc.mid", m => { pcb(m).items.find(i => i.kind === "track" && i.arc).arc.r += 0.5; }],
  ["kicad-census", "zone.net", m => { pcb(m).items.find(i => i.kind === "polygon" && i.net).net = "WRONG"; }],
  ["kicad-census", "zone.priority", m => { pcb(m).items.find(i => i.kind === "polygon").pourIndex += 10; }],
  ["kicad-census", "zone.connect_pads", m => { for (const i of pcb(m).items) if (i.kind === "polygon") i.connectStyle = "relief"; }],
  ["kicad-census", "zone.connect_pads", m => { for (const i of pcb(m).items) delete i.connectOverrides; }],
  ["kicad-census", "footprint.zone_connect", m => { for (const i of pcb(m).items) delete i.connectOverrides; }],
  ["kicad-census", "footprint/pad.zone_connect", m => { for (const i of pcb(m).items) delete i.connectOverrides; }],
  ["kicad-census", "footprint.clearance", m => { m.rules.list = m.rules.list.filter(r => r.gap !== 0.18); }],
  ["kicad-census", "footprint/pad.clearance", m => { m.rules.list.find(r => /pin.number = "1"/.test(r.scope.source)).gap = 0.12; }],
  ["kicad-census", "zone/polygon.pts", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && i.name === "GND planes") i.points = [[1, 1], [49, 1], [49, 39], [1, 39]]; }],
  ["kicad-census", "zone.fill.mode", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && i.fillMode === "hatched") i.fillMode = "solid"; }],
  ["kicad-census", "zone.fill.hatch_thickness", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && i.hatchWidth) i.hatchWidth += 0.1; }],
  ["kicad-census", "zone.fill.hatch_gap", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && i.hatchPitch) i.hatchPitch += 0.1; }],
  ["kicad-census", "zone.keepout.tracks", m => { for (const i of pcb(m).items) if (i.kind === "graphic" && i.keepout) i.keepoutRestrictions = 0; }],
  ["kicad-census", "gr_text", m => { for (const i of pcb(m).items) if (i.kind === "label") i.text = "WRONG"; }],
  ["kicad-census", "gr_text.at", m => { for (const i of pcb(m).items) if (i.kind === "label") i.angle = (i.angle || 0) + 15; }],
  ["kicad-census", "gr_rect.locked", m => { for (const i of pcb(m).items) if (i.kind === "graphic") delete i.locked; }],
  ["kicad-census", "gr_text.layer.knockout", m => { for (const i of pcb(m).items) if (i.kind === "label") { delete i.knockout; delete i.inverted; } }],
  ["kicad-demo", "kicad_pro/net_settings/classes.clearance", m => { for (const r of m.rules.list) if (r.type === "clearance") r.gap += 0.1; }],
  ["kicad-demo", "kicad_pro/net_settings/classes.track_width", m => { for (const r of m.rules.list) if (r.type === "width") delete r.preferred; }],
  ["kicad-demo", "kicad_pro/net_settings/classes.via_diameter", m => { for (const r of m.rules.list) if (r.type === "viaStyle") delete r.diameterPreferred; }],
  ["kicad-demo", "kicad_pro/net_settings/netclass_assignments.GND", m => { m.signals.nets.GND.tags = []; }],
  ["kicad-census", "kicad_pro/board/design_settings/rules.min_via_diameter", m => { for (const r of m.rules.list) if (r.type === "viaStyle") r.diameterMin += 0.2; }],
  ["kicad-demo", "kicad_pro/board/design_settings/rules.min_track_width", m => { for (const r of m.rules.list) if (r.type === "width") r.min += 0.1; }],
  ["kicad-census", "kicad_pro/board/design_settings/rules.min_hole_clearance", m => { for (const r of m.rules.list) if (r.type === "clearance") delete r.objects; }],
  ["kicad-census", "kicad_pro/board/design_settings/rules.min_copper_edge_clearance", m => { m.rules.list = m.rules.list.filter(r => r.type !== "boardOutlineClearance"); }],
  ["kicad-census", "kicad_pro/board/design_settings/rules.min_copper_edge_clearance", m => { for (const i of pcb(m).items) if (i.kind === "polygon") i.boardClearance += 0.1; }],
  // User.1 keeps a layer of its own, beside the Dwgs.User objects on Mechanical 1.
  ["kicad-census", "gr_arc.layer", m => { for (const i of pcb(m).items) if (i.layer === "Mechanical 32") i.layer = "Mechanical"; }],
  // a board without a stored layer stack, a part on each side, models and escaped text
  ["kicad-two-layer", "layers/layer.type", m => { pcb(m).stackup = {layers: [{type: "Plane", key: "Top"}, {type: "Signal", key: "Bottom"}]}; }],
  ["kicad-two-layer", "footprint/fp_line.layer", m => { part(m, "J1").layer = "Top"; }],
  ["kicad-two-layer", "footprint/fp_line.layer", m => { const s = footprint(m, "J1").shapes.find(s => s.layer === "Mechanical 13"); delete s.layer; s.style = "package"; }],
  ["kicad-two-layer", "gr_text", m => { for (const i of pcb(m).items) if (i.kind === "label") i.text = i.text.trim(); }],
  ["kicad-two-layer", "gr_text", m => { for (const i of pcb(m).items) if (i.kind === "label") i.text = i.text.replace(/\n/g, "n"); }],
  ["kicad-two-layer", "footprint/model", m => { delete footprint(m, "SW1").model3d; }],
  ["kicad-two-layer", "footprint/model", m => { footprint(m, "SW1").model3d.more.shift(); }],
  ["kicad-two-layer", "footprint/model.path", m => { footprint(m, "SW1").bodyModels[0].link = "${KIPRJMOD}/knob.step"; }],
  ["kicad-two-layer", "footprint/model.offset.xyz", m => { footprint(m, "SW1").model3d.more[0].offset[2] = 0; }],
  ["kicad-two-layer", "footprint/model.rotate.xyz", m => { footprint(m, "SW1").model3d.more[0].rotation[0] *= -1; }],
  ["kicad-two-layer", "footprint/model.scale.xyz", m => { delete footprint(m, "SW1").model3d.more[0].scale; }],
  ["kicad-two-layer", "footprint/model.hide", m => { delete footprint(m, "SW1").model3d.more[0].hidden; }],
  ["kicad-two-layer", "footprint/model.path", (m, r) => rewriteReport(r, /VRML reference/i)],
  ["kicad-two-layer", "footprint/model.opacity", (m, r) => rewriteReport(r, /opacity of the model/i)],
  // library footprints: read like one placed at the origin, by the rules above
  ["kicad-lib-footprints", "footprint", m => { own(m, "SOIC-8_Test").name = "SOIC-8"; }],
  ["kicad-lib-footprints", "footprint/pad", m => { pad(m, "SOIC-8_Test", 1).x += 0.1; }],
  ["kicad-lib-footprints", "footprint/fp_line", m => { for (const s of shapes(m, "SOIC-8_Test", "path")) s.points[0][0] += 0.1; }],
  ["kicad-lib-footprints", "module.descr", m => { m.library.find(d => d.name === "DIP-4_Legacy").description = ""; }],
  ["kicad-lib-footprints", "module/pad.drill", m => { pad(m, "DIP-4_Legacy", 1).drill += 0.1; }],
  ["kicad-lib-pair", "footprint.descr", m => { const f = own(m, "SOIC-8_Test"); f.description = "changed"; }],
  ["kicad-lib-census", "footprint.clearance", m => { own(m, "QFN-8_Custom").clearance = 0.2; }],
  ["kicad-lib-census", "footprint.zone_connect", m => { own(m, "QFN-8_Custom").zoneConnect = 2; }],
  ["kicad-lib-census", "footprint.solder_mask_margin", m => { pad(m, "QFN-8_Custom", 4).maskExpansion = 0; }],
  ["kicad-lib-census", "footprint.net_tie_pad_groups", m => { own(m, "NetTie_2").netTieGroups = []; }],
  ["kicad-lib-census", "footprint.attr.board_only", m => { delete m.library.find(d => d.name === "NetTie_2").parameters; }],
  ["kicad-lib-census", "footprint.attr.exclude_from_bom", m => { delete m.library.find(d => d.name === "NetTie_2").excludeFromBOM; }],
  ["kicad-lib-census", "footprint/pad.clearance", m => { for (const p of own(m, "QFN-8_Custom").pads) delete p.clearance; }],
  ["kicad-lib-census", "footprint/pad.zone_connect", m => { for (const p of own(m, "QFN-8_Custom").pads) delete p.zoneConnect; }],
  ["kicad-lib-census", "footprint/pad.remove_unused_layers", m => { delete pad(m, "QFN-8_Custom", 6).removeUnusedLayers; }],
  ["kicad-lib-census", "footprint/pad.keep_end_layers", m => { delete pad(m, "QFN-8_Custom", 6).keepEndLayers; }],
  ["kicad-lib-census", "footprint/pad.zone_layer_connections", m => { pad(m, "QFN-8_Custom", 6).zoneLayerConnections = ["F.Cu"]; }],
  ["kicad-lib-census", "footprint/pad.chamfer", m => { pad(m, "QFN-8_Custom", 2).poly[0][0] += 0.02; }],
  ["kicad-lib-census", "footprint/pad.shape", m => { pad(m, "Curves", 2).shape = "round"; }],  // a trapezoid with equal sides
  ["kicad-lib-census", "footprint/pad.size", m => { pad(m, "Curves", 3, 1).h = 0.6; }],  // two pads of one number on one centre
  ["kicad-lib-census", "footprint/pad.primitives", m => { const p = pad(m, "Curves", 1); p.poly = p.poly.filter(([x]) => x <= 0.5); }],  // the arc in the outline
  ["kicad-lib-census", "footprint/zone.layers", m => { const f = own(m, "Curves"); f.shapes = f.shapes.filter(s => !s.keepout || s.layer !== "Bottom"); }],
  ["kicad-lib-census", "footprint/zone.layers", m => { const [area] = shapes(m, "Curves", "path", s => s.keepout); area.layer = "Keepout"; }],  // two layers, not every one
  ["kicad-lib-census", "footprint/zone/polygon.pts", m => { for (const s of shapes(m, "Curves", "path", s => s.keepout)) s.points = s.points.filter(([x]) => x <= 5); }],
  ["kicad-lib-census", "footprint/zone.keepout.tracks", m => { for (const s of own(m, "QFN-8_Custom").shapes) if (s.keepoutRestrictions) s.keepoutRestrictions = 31; }],
  ["kicad-lib-census", "footprint/fp_poly", (m, r) => { const [s] = shapes(m, "Curves", "path", s => s.layer === "Silk"); s.points = s.points.filter(([x]) => x <= 1); rewriteReport(r, /represented by straight segments/i, null); }],
  ["kicad-lib-census", "footprint/fp_circle", m => { shapes(m, "Curves", "circle")[0].r = 0.3; }],  // a dot as wide as its line
  ["kicad-lib-census", "footprint/fp_circle", m => { shapes(m, "Curves", "circle")[0].fill = false; }],
  ["kicad-lib-census", "footprint/fp_text", m => { shapes(m, "QFN-8_Custom", "text", s => s.text === ".Designator")[0].text = "${REFERENCE}"; }],
  ["kicad-lib-census", "module/fp_text", m => { shapes(m, "Old_Module", "text")[0].text = "%R"; }],
  ["kicad-lib-census", "module/fp_arc", m => { shapes(m, "Old_Module", "path", s => s.arc)[0].points.splice(1, 99, [1.2, 1.2], [0, 2]); }],  // the same ends
  ["kicad-lib-census", "module/pad.type", m => { pad(m, "Old_Module", "").plated = true; }],
  ["kicad-lib-census", "module/pad.drill", m => { pad(m, "Old_Module", "").slotLength = 1.5; }],
  ["kicad-lib-census", "module/model.path", (m, r) => { own(m, "Old_Module").model3d.link = "${KISYS3DMOD}//Old.3dshapes/Old.step"; rewriteReport(r, /VRML reference/i, null); }],
  ["kicad-lib-census", "module/pad.type", (m, r) => rewriteReport(r, /connector pads import as surface pads/i, null)],
  ["kicad-lib-census", "footprint/property.at", (m, r) => rewriteReport(r, /no designator or value text/i, null)],
  ["kicad-lib-census", "footprint.attr.dnp", (m, r) => rewriteReport(r, /do-not-populate mark of a library footprint/i, null)],
  ["kicad-lib-census", "footprint.placed", (m, r) => rewriteReport(r, /placed mark is not kept/i, null)],
  // reported: the row passes only while the Import Report names the property or note
  ["kicad-census", "footprint.placed", (m, r) => rewriteReport(r, /placed mark is not kept/i)],
  ["kicad-census", "footprint.attr.exclude_from_pos_files", (m, r) => rewriteReport(r, /exclusion from position files is not kept/i)],
  ["kicad-census", "zone.fill.island_area_min", (m, r) => rewriteReport(r, /island area limit is not kept/i)],
  ["kicad-census", "zone.fill.smoothing", (m, r) => rewriteReport(r, /corner smoothing/i)],
  ["kicad-census", "zone.name", (m, r) => rewriteReport(r, /rule area's name is not kept/i)],
  ["kicad-census", "via.free", (m, r) => rewriteReport(r, /free-via mark is not kept/i)],
  ["kicad-census", "footprint/fp_line.stroke.type", (m, r) => rewriteReport(r, /dash style is drawn as a solid line/i)],
  ["kicad-census", "footprint/fp_line.locked", (m, r) => rewriteReport(r, /an object inside a footprint has no lock of its own/i)],
  ["kicad-demo", "kicad_pro/net_settings/netclass_patterns", (m, r) => rewriteReport(r, /expression is applied/i, null)],
  // named() fallback & near-miss rejection: an unrelated or pluralized reason must not excuse the field
  ["kicad-census", "zone.name", (m, r) => rewriteReport(r, /rule area's name is not kept/i, "rule area names were changed")],
  ["kicad-census", "via.free", (m, r) => rewriteReport(r, /free-via mark is not kept/i, "free_extra mark changed")],
  ["kicad-census", "zone.fill.hatch_border_algorithm", (m, r) => rewriteReport(r, /hatch fill settings are not kept/i, "unrelated hatch setting changed")],
];

const baseline = Object.fromEntries(Object.keys(FIXTURES).map(id => [id, rowsOf(id, imported[id])]));
for (const [id, rows] of Object.entries(baseline)) {
  const failing = [...rows.values()].filter(r => r.gating && !r.pass).map(r => r.id);
  assert.deepEqual(failing, [], id + ": every KiCad census row is accounted for");
}
for (const [id, row, breakIt] of CASES) {
  assert.ok(baseline[id].get(row)?.pass, id + " " + row + " passes before the change");
  const broken = clone(imported[id]);
  breakIt(broken.model, broken);
  const after = rowsOf(id, broken).get(row);
  assert.ok(after && !after.pass && after.metric.lost > 0, id + " " + row + " rejects the broken value: " + JSON.stringify(after?.metric));
}
// Verify rewriteReport preserves source identity: a valid reason keeps zone.name reported and passing,
// while status="kept" and a near-miss reason both fail as lost.
{
  const valid = clone(imported["kicad-census"]);
  rewriteReport(valid, /rule area's name is not kept/i, "rule area's name is not kept");
  const rValid = rowsOf("kicad-census", valid).get("zone.name");
  assert.ok(rValid && rValid.pass && rValid.metric.reported === 1 && rValid.metric.lost === 0,
    "rewriting with valid reason must stay reported and pass: " + JSON.stringify(rValid?.metric));
  const kept = clone(imported["kicad-census"]);
  rewriteReport(kept, /rule area's name is not kept/i, null);
  const rKept = rowsOf("kicad-census", kept).get("zone.name");
  assert.ok(rKept && !rKept.pass && rKept.metric.lost === 1,
    "clearing status to kept must fail as lost: " + JSON.stringify(rKept?.metric));
}
// Catch-all removal check: an unknown kicad_pro/* entry without a spec or report row must fail as lost, not pass as held.
{
  const bogus = {kind: "kicad_pro/unmapped_section", id: "unmapped_section", fields: {}};
  Object.defineProperties(bogus, {file: {value: "demo.kicad_pro"}, address: {value: "unmapped_section"}, addr: {value: {}}, ancestors: {value: []}, node: {value: {}}, parent: {value: entriesOf["kicad-demo"].find(e => e.kind === "kicad_pro")}});
  const after = rowsOf("kicad-demo", imported["kicad-demo"], [...entriesOf["kicad-demo"], bogus]).get("kicad_pro/unmapped_section");
  assert.ok(after && !after.pass && after.metric.lost === 1, "unmapped kicad_pro/* kind must fail as lost: " + JSON.stringify(after?.metric));
}
console.log("PASS KiCad census rules: every row accounted for; " + CASES.length + " rules + unmapped kicad_pro check each reject broken values");
