"use strict";
const {assert, eq, deq, load, utf8, errCode} = require("../support/format2-test.cjs");
const {nativeCAD, nativeRecords, nativeRoundTrip} = require("../support/native-cad.cjs");
load("board-shape", "eco", "revisions");
const A = Waffle, R = WaffleRevisions, F = WaffleFormat2, M = WaffleFormat2Model;
const fixture = () => nativeCAD("source-geometry"), origMeta = () => nativeCAD("source-metadata");
const pcb = p => p.documents.find(d => d.kind === "pcb"), part = d => d.items.find(i => i.kind === "part"), item = (d, id) => d.items.find(i => i.id === id);
const round = (prj, rev) => nativeRoundTrip(prj, rev, nativeRecords(prj.id).read), time = new Date("2026-01-01T00:00:00Z");
const expectInvalid = (cases, make = fixture) => { for (const [ed, msg] of cases) { const q = make(); ed(pcb(q), q); assert.throws(() => A.validate(q), /Invalid Waffle editor model/, msg); } };

const p = fixture(), d = pcb(p), rev = R.freeze(p, {date: time, time}), released = round(p, rev.letter);
deq([A.pathArc(item(d, "native-arc")) === item(d, "native-arc").arc, item(d, "legacy-arc").arc, item(d, "copper-region").regionShape.cutouts[0][0].kind,
  d.boardShape.cutoutRegions[0].cutouts.length, part(d).bodies3d[0].modelId, item(d, "drilled-slot").slotLength, item(d, "plane").powerPlane.pad.entries,
  item(d, "lettered").sourceTextBox.letterSet, p.library[0].footprint.pads[0].maskExpansion, p.library[0].footprint.shapes[0].keepoutRestrictions,
  pcb(round(p)), pcb(released), released.library],
[true, true, "arc", 1, d.bodyModels[0].id, 1.5, 4, 0, .07, 31, d, d, p.library]);
part(d).x += 1; assert.notEqual(part(pcb(round(p))).x, part(pcb(round(p, rev.letter))).x);

const aliases = fixture(), aliasBoard = pcb(aliases);
aliasBoard.bodyModels.push({id: "alias", file: "Alias.step", assetId: aliasBoard.bodyModels[0].id}, {id: "unresolved", file: "External.step"});
part(aliasBoard).bodies3d[0].modelId = "alias"; const reAliases = pcb(round(A.validate(aliases)));
const packaged = fixture(), fp = packaged.library[0].footprint;
Object.assign(fp, {bodyModelVersion: 1, bodies3d: part(aliasBoard).bodies3d, bodyModels: aliasBoard.bodyModels}); fp.bodies3d[0].sourceRecord = "footprint/data#1";
const savedFp = round(A.validate(packaged)).library[0].footprint, rounded = fixture();
Object.assign(item(pcb(rounded), "drilled-slot"), {shape: "roundrect", roundrectRadiusRatio: .5, stackMode: "tmb", padStack: {Top: {roundrectRadiusRatio: .25}}});
Object.assign(rounded.library[0].footprint.pads[0], {shape: "roundrect", roundrectRadiusRatio: 0});
const rAgain = round(A.validate(rounded)), lettering = fixture(), table = pcb(lettering).pcbDrawing.letterSets[0]; table[128512] = [12345, table[65][1]];
deq([part(reAliases).bodies3d[0].modelId, reAliases.bodyModels.map(m => m.file), reAliases.bodyModels[1].model, reAliases.bodyModels[1].stepText,
  reAliases.bodyModels[2].model, savedFp.bodies3d, savedFp.bodyModels, rAgain.documents, rAgain.library, pcb(round(A.validate(lettering))).pcbDrawing.letterSets[0]],
["alias", aliasBoard.bodyModels.map(m => m.file), reAliases.bodyModels[0].model, reAliases.bodyModels[0].stepText, undefined,
  fp.bodies3d, reAliases.bodyModels, rounded.documents, rounded.library, table]);

const drills = fixture(), drillBoard = pcb(drills);
drillBoard.sourceDrillDrawing = {tools: [{mark: 4, diameter: .6, slot: 1.5, plated: false, hits: 1, slotted: true}]};
item(drillBoard, "drilled-slot").sourceDrillTool = 0; drills.sourceDrillPlots = [{board: "fixture.pcbdoc", size: .508}, {board: "other.pcbdoc", size: null}];
const drillRev = R.freeze(drills, {date: time, time});
for (const des of [round(drills), round(drills, drillRev.letter)]) {
  const slot = item(pcb(des), "drilled-slot"), [tool] = pcb(des).sourceDrillDrawing.tools;
  deq([pcb(des).sourceDrillDrawing, slot.drill, slot.slotLength], [drillBoard.sourceDrillDrawing, tool.diameter, tool.slot]);
}
const region = {version: 2, contour: {kind: "future"}, cutouts: []};
expectInvalid([[b => { item(b, "native-arc").arc.r = -1; }, "arc r"], [b => { item(b, "copper-region").regionShape.cutouts[0][0].r = -1; }, "cutout r"],
  [b => { item(b, "copper-region").planeVoid = "true"; }, "planeVoid"], [b => { b.boardShape.cutoutRegions[99] = b.boardShape.cutoutRegions[0]; }, "cutout override"],
  [b => { part(b).bodies3d[0].rotation.pop(); }, "rotation"], [b => { delete b.bodyModels[0].stepText; b.bodyModels[0].zlib = "A!+b"; }, "zlib"],
  [b => { b.bodyModels.push({id: "alias", file: "A.step", assetId: "missing"}); }, "missing alias"], [b => { b.bodyModels.push({id: "alias", file: "A.step", assetId: "alias"}); }, "self alias"],
  [b => { b.bodyModels[0].assetId = "a"; }, "alias payload"],
  [b => { b.bodyModels.push({id: "unresolved", file: "External.step"}, {id: "alias", file: "A.step", assetId: "unresolved"}); }, "unresolved alias"],
  [(b, q) => { q.library[0].footprint.bodyModels = [{id: "alias", file: "A.step", assetId: b.bodyModels[0].id}]; }, "fp alias"],
  [b => { item(b, "drilled-slot").slotLength = .1; }, "slotLength"], [b => { item(b, "drilled-slot").roundrectRadiusRatio = .6; }, "radius>.5"],
  [(b, q) => { q.library[0].footprint.pads[0].roundrectRadiusRatio = -.1; }, "radius<0"], [b => { item(b, "drilled-slot").padStack = {Top: {roundrectRadiusRatio: ".25"}}; }, "land radius"],
  [b => { item(b, "drilled-slot").sourceDrillTool = -.1; }, "drill tool"], [b => { b.sourceDrillDrawing = {tools: [{...drillBoard.sourceDrillDrawing.tools[0], hits: -1}]}; }, "hits"],
  [(b, q) => { q.sourceDrillPlots = [{board: "fixture.pcbdoc", size: ".508"}]; }, "plot size"], [b => { b.sourceRuleLayers = {"Inner 2": 4}; }, "rule layer"],
  [b => { item(b, "plane").powerPlane.pad.entries = 3; }, "plane entries"], [b => { b.pcbDrawing.letterSets[0]["65"][0] = "12000"; }, "advance"],
  [b => { b.pcbDrawing.letterSets[0]["65"][0] += .125; }, "ticks"], [(b, q) => { q.library[0].footprint.shapes[0].keepoutRestrictions = 32; }, "5-bit mask"],
  [b => { item(b, "copper-region").regionShape = region; }, "later contour"], [b => { b.boardShape.cutoutRegions[0] = region; }, "later hole"]]);

const meta = origMeta(), mp = pcb(meta), model = mp.bodyModels[0]; part(mp).x += 1;
const reMeta = round(meta), metaRev = R.freeze(reMeta, {date: time, time}), detached = origMeta(); delete pcb(detached).sourceRules;
deq([F.sha256(utf8(model.stepText)), mp.appliedSourceRuleRecords, mp.pcbDrawing.pours[0].subPolygonIndex, mp.pcbDrawing.nativeText, part(mp).boardLabels[0].sourceTextBox.writingOffset,
  part(mp).hiddenBoardLabels[0].field, pcb(reMeta), pcb(round(reMeta, metaRev.letter)), pcb(A.validate(detached)).appliedSourceRuleRecords],
[model.model.sha256, [2], 4, true, [-.2, .35], "value", mp, mp, [2]]);
const withRules = () => { const q = origMeta(); pcb(q).sourceRules = ["RECORD=Rule|RULEKIND=Clearance", "RECORD=Rule|RULEKIND=Width"]; return q; };
expectInvalid([[0], [3], [2, 2]].map(r => [b => { b.appliedSourceRuleRecords = r; }, "rules"]), withRules);
const anchor = "future-anchor";
expectInvalid([...[-1, .5, 0x100000000].map(c => [b => { b.bodyModels[0].checksum = c; }, "u32"]),
  ...[[0], [10001], [2, 2]].map(r => [b => { delete b.sourceRules; b.appliedSourceRuleRecords = r; }, "detached"]),
  [b => { b.pcbDrawing.nativeText = false; }, "nativeText"], [b => { part(b).boardLabels[0].sourceTextBox.writingOffset = [1]; }, "offset"],
  [b => { part(b).hiddenBoardLabels[0].size = 0; }, "size"], [b => { part(b).boardLabels[0].sourceTextBox.sourceJustify = anchor; }, "anchor"]], origMeta);

function editedFuture(name, mutate, editedId) {
  const {manifest, read} = nativeRecords(name), member = M.manifest(manifest).members.find(m => m.kind === "pcb");
  const source = M.parse(read(member.path)), rows = Array.from(source.records(), r => A.clone(r)); mutate(rows);
  const wire = (fmt, hdr = {}) => [F.canonical({...source.header, formatVersion: fmt, ...hdr}), ...rows.map(r => F.canonical(r))].join("\n") + "\n";
  const fut = M.parse(wire("2.1")), pl = fut.get(editedId), out = M.parse(F.serialize(F.edit(fut, {put: [{...pl, at: [pl.at[0] + 1e6, pl.at[1]]}]})));
  deq([out.header.formatVersion, out.get(editedId).at], ["2.1", [pl.at[0] + 1e6, pl.at[1]]]);
  for (const row of rows) if (row.id !== editedId) deq(out.get(row.id), row);
  const major = M.parse(wire("3.0", {compatibleWith: "2.0"})); eq(major.readOnly, true);
  assert.throws(() => F.edit(major, {remove: [editedId]}), errCode("read-only-format")); return out;
}
eq(editedFuture("source-metadata", rows => { rows.find(r => r.id === "metadata-placement").boardLabels[0].sourceTextBox.sourceJustify = anchor; },
  "metadata-placement").get("metadata-placement").boardLabels[0].sourceTextBox.sourceJustify, anchor);
deq(editedFuture("source-geometry", rows => {
  rows.find(r => r.id === "copper-region").regionShape = region; rows.find(r => r.kind === "documentSettings").value.boardShape.cutoutRegions[0] = region;
}, "sample-placement").get("copper-region").regionShape, region);

load("translator-provenance", "import-sidecars");
const combined = fixture(), board = pcb(combined), ruleLayers = {"Inner 2": "Inner 4", "Inner 3": null}, raw = utf8("RECORD=DrillDrawing|TOOL=4|DIAMETER=0.6");
board.sourceRuleLayers = ruleLayers; combined.sourceDrillPlots = drills.sourceDrillPlots;
const prov = {version: 1, files: [{name: "Drill legend.txt", bytes: raw, sha256: F.sha256(raw)}]};
WaffleTranslatorProvenance.separate(combined, prov); deq([board.sourceRuleLayers, combined.sourceDrillPlots], [undefined, undefined]);
const store = WaffleImportSidecars.prepareSync([{scopeId: "synthetic-drill", documents: [board.id], names: [board.name], report: {translator: "altium", kinds: ["pcb"]}, provenance: prov}]);
const ref = store.refs[0], projected = WaffleTranslatorProvenance.toLegacy(round(combined), WaffleImportSidecars.restore(WaffleImportSidecars.parse(store.files.get(ref.path), ref)).provenance);
deq([pcb(projected).sourceRuleLayers, projected.sourceDrillPlots], [ruleLayers, drills.sourceDrillPlots]);
console.log("Native working and frozen boards retain exact geometry, STEP models, labels and foreign drill records.");
