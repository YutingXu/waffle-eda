"use strict";
// Schematic List (app/packages/pcb-editing/pcb-list.js): text strings, text frames, notes,
// bus entries and No-ERC markers — enumeration, filtering, metadata, editability and bulk apply.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "sch-objects", "nav-common", "pcb-list"]) require(appFile(m + ".js"));

const A = Waffle, S = WaffleSchObjects, L = WafflePCBList;
const project = A.project("SCH List", WaffleParts.catalogue);
const sch = project.documents.find(d => d.kind === "schematic");
const pcb = project.documents.find(d => d.kind === "pcb");
const defs = new Map(project.library.map(d => [d.id, d]));

const textStr = {id: A.id(), kind: "label", x: 10, y: 20, text: "Rev A", angle: 90};
const textFrame = S.make("textframe", [30, 40], {w: 25, h: 12, text: "Frame details"});
const orgFrame = S.make("frame", [0, 0], {w: 100, h: 80, text: "Power Supply"});
const note = S.make("textframe", [50, 60], {w: 20, h: 10, text: "Check R1", note: true});
const richNote = {
  ...S.make("textframe", [55, 65], {w: 20, h: 10, text: "Rich note", note: true}),
  richText: {blocks: [{style: "paragraph", runs: [{text: "Rich note"}]}]}
};
const busEntry = S.make("busentry", [70, 80], {angle: 180});
const noErc = S.make("noerc", [90, 100]);
const graphic = {id: A.id(), kind: "graphic", points: [[15, 25], [35, 25]]};
const image = {id: A.id(), kind: "image", x: 12, y: 18, w: 30, h: 20, src: "data:image/png;base64,AAAA", angle: 90};
const assetImage = {id: A.id(), kind: "image", name: "photo.png", x: 14, y: 22, w: 30, h: 20, angle: 90, asset: {sha256: "a".repeat(64), byteLength: 16, mediaType: "image/png"}};
const imageMarkup = {id: A.id(), kind: "imageMarkup", imageId: image.id, shape: "box", at: [100000, 100000], to: [400000, 400000], width: 4000, colour: "#aa3344"};
const penStroke = {
  ...S.make("textframe", [40, 45], {w: 15, h: 8, text: "Pen stroke", note: true}),
  ink: {brush: "pen", colour: "violet", width: 0.55, at: [0, 0], p: 128, path: [2, 2, 128]}
};
const highlightStroke = {
  ...S.make("textframe", [42, 48], {w: 15, h: 8, text: "Highlight", note: true}),
  ink: {brush: "highlighter", colour: "yellow", width: 2.4, at: [0, 0], p: 128, path: [3, 0, 128]}
};

sch.items.push(textStr, textFrame, orgFrame, note, richNote, busEntry, noErc, graphic, image, assetImage, imageMarkup, penStroke, highlightStroke);
A.validate(project);

// 1. SCH_KINDS includes schematic item kinds with expected labels.
assert.equal(L.SCH_KINDS.label, "Text");
assert.equal(L.SCH_KINDS.textframe, "Text Frame");
assert.equal(L.SCH_KINDS.note, "Note");
assert.equal(L.SCH_KINDS.busentry, "Bus Entry");
assert.equal(L.SCH_KINDS.noerc, "No ERC");
assert.equal(L.SCH_KINDS.graphic, "Graphic");
assert.equal(L.SCH_KINDS.image, "Image");
assert.equal(L.SCH_KINDS.imageMarkup, "Image Annotation");

// 2. Enumeration and cell metadata.
const all = L.rows(sch, defs);
assert.equal(all.length, sch.items.length);
assert.ok(all.every(r => L.SCH_KINDS[r.kind]), "every row has a known SCH_KINDS key");

const byId = new Map(all.map(r => [r.id, r]));
assert.deepEqual(byId.get(textStr.id).kind, "label");
const textCells = byId.get(textStr.id).cells;
assert.equal(textCells.kind, "Text");
assert.equal(textCells.name, "Rev A");
assert.equal(textCells.value, "");
assert.equal(textCells.layer, "");
assert.equal(textCells.net, "");
assert.equal(textCells.x, 10);
assert.equal(textCells.y, 20);
assert.equal(textCells.width, null);
assert.equal(textCells.size, undefined);
assert.equal(textCells.drill, null);
assert.equal(textCells.rotation, 90);
assert.equal(textCells.length, null);
assert.equal(textCells.sheet, sch.name);
assert.equal(textCells.locked, "No");

assert.equal(byId.get(textFrame.id).kind, "textframe");
assert.equal(byId.get(textFrame.id).cells.kind, "Text Frame");
assert.equal(byId.get(textFrame.id).cells.name, "Frame details");
assert.equal(byId.get(textFrame.id).cells.x, 30);
assert.equal(byId.get(textFrame.id).cells.y, 40);
assert.equal(byId.get(textFrame.id).cells.rotation, null);

assert.equal(byId.get(orgFrame.id).kind, "textframe");
assert.equal(byId.get(orgFrame.id).cells.kind, "Text Frame");
assert.equal(byId.get(orgFrame.id).cells.name, "Power Supply");

assert.equal(byId.get(note.id).kind, "note");
assert.equal(byId.get(note.id).cells.kind, "Note");
assert.equal(byId.get(note.id).cells.name, "Check R1");
assert.equal(byId.get(note.id).cells.x, 50);
assert.equal(byId.get(note.id).cells.y, 60);
assert.equal(byId.get(note.id).cells.rotation, null);

assert.equal(byId.get(richNote.id).kind, "note");
assert.equal(byId.get(richNote.id).cells.kind, "Note");
assert.equal(byId.get(richNote.id).cells.name, "Rich note");

assert.equal(byId.get(busEntry.id).kind, "busentry");
assert.equal(byId.get(busEntry.id).cells.kind, "Bus Entry");
assert.equal(byId.get(busEntry.id).cells.name, "");
assert.equal(byId.get(busEntry.id).cells.x, 70);
assert.equal(byId.get(busEntry.id).cells.y, 80);
assert.equal(byId.get(busEntry.id).cells.rotation, 180);

assert.equal(byId.get(noErc.id).kind, "noerc");
assert.equal(byId.get(noErc.id).cells.kind, "No ERC");
assert.equal(byId.get(noErc.id).cells.name, "");
assert.equal(byId.get(noErc.id).cells.x, 90);
assert.equal(byId.get(noErc.id).cells.y, 100);
assert.equal(byId.get(noErc.id).cells.rotation, null);

assert.equal(byId.get(graphic.id).kind, "graphic");
assert.equal(byId.get(graphic.id).cells.kind, "Graphic");
assert.equal(byId.get(graphic.id).cells.x, 15);
assert.equal(byId.get(graphic.id).cells.y, 25);
assert.equal(byId.get(graphic.id).cells.rotation, null);

assert.equal(byId.get(image.id).kind, "image");
assert.equal(byId.get(image.id).cells.kind, "Image");
assert.equal(byId.get(image.id).cells.x, 12);
assert.equal(byId.get(image.id).cells.y, 18);
assert.equal(byId.get(image.id).cells.rotation, null, "inline-data image is not rotatable");
assert.equal(byId.get(assetImage.id).kind, "image");
assert.equal(byId.get(assetImage.id).cells.rotation, 90, "asset-backed image reports rotation");

assert.equal(byId.get(imageMarkup.id).kind, "imageMarkup");
assert.equal(byId.get(imageMarkup.id).cells.kind, "Image Annotation");

assert.equal(byId.get(penStroke.id).kind, "note");
assert.equal(byId.get(penStroke.id).cells.name, "Pen stroke");
assert.equal(byId.get(highlightStroke.id).kind, "note");
assert.equal(byId.get(highlightStroke.id).cells.name, "Highlight");

// 3. Kind filtering and ID selection filtering.
assert.deepEqual(L.rows(sch, defs, {kinds: ["label"]}).map(r => r.id), [textStr.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["textframe"]}).map(r => r.id), [textFrame.id, orgFrame.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["note"]}).map(r => r.id), [note.id, richNote.id, penStroke.id, highlightStroke.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["busentry"]}).map(r => r.id), [busEntry.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["noerc"]}).map(r => r.id), [noErc.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["graphic"]}).map(r => r.id), [graphic.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["image"]}).map(r => r.id), [image.id, assetImage.id]);
assert.deepEqual(L.rows(sch, defs, {kinds: ["imageMarkup"]}).map(r => r.id), [imageMarkup.id]);
assert.deepEqual(
  L.rows(sch, defs, {ids: [textStr.id, note.id, noErc.id]}).map(r => r.id),
  [textStr.id, note.id, noErc.id]
);
assert.deepEqual(
  L.rows(sch, defs, {kinds: ["note", "busentry"]}).map(r => r.id),
  [note.id, richNote.id, busEntry.id, penStroke.id, highlightStroke.id]
);

// 4. Editability checks (including ink strokes, graphic/image/imageMarkup, and pcb:true gating).
assert.equal(L.editable("name", textStr, sch), true);
assert.equal(L.editable("x", textStr, sch), true);
assert.equal(L.editable("y", textStr, sch), true);
assert.equal(L.editable("rotation", textStr, sch), true);
assert.equal(L.editable("value", textStr, sch), false);
assert.equal(L.editable("layer", textStr, sch), false, "PCB-only layer field is not editable on schematic labels");
assert.equal(L.editable("size", textStr, sch), false, "PCB-only size field is not editable on schematic labels");

assert.equal(L.editable("name", textFrame), true);
assert.equal(L.editable("x", textFrame), true);
assert.equal(L.editable("y", textFrame), true);
assert.equal(L.editable("rotation", textFrame), false);

assert.equal(L.editable("name", note), true);
assert.equal(L.editable("x", note), true);
assert.equal(L.editable("y", note), true);
assert.equal(L.editable("rotation", note), false);

assert.equal(L.editable("name", richNote), false, "rich-text notes do not inline-edit plain text");
assert.equal(L.editable("x", richNote), true);
assert.equal(L.editable("name", penStroke, sch), false, "ink pen strokes cannot have Pen stroke overwritten via name");
assert.equal(L.editable("name", highlightStroke, sch), false, "ink highlight strokes cannot have Highlight overwritten via name");
assert.equal(L.editable("name", {kind: "textframe", math: true, text: "x=1"}), false);
assert.equal(L.editable("name", {kind: "textframe", widget: {type: "todo"}, text: "todo"}), false);
assert.equal(L.editable("name", {kind: "textframe", calculation: {languageVersion: 1}, text: "a=1"}), false);
assert.equal(L.editable("name", {kind: "textframe", sticky: {colour: "amber"}, text: "sticky"}), false);
assert.equal(L.editable("name", {kind: "textframe", callout: {colour: "blue"}, text: "callout"}), false);
assert.equal(L.editable("name", {kind: "textframe", sketch: true, text: "sketch"}), false);

assert.equal(L.editable("x", busEntry), true);
assert.equal(L.editable("y", busEntry), true);
assert.equal(L.editable("rotation", busEntry, sch), true);
assert.equal(L.editable("name", busEntry), false);

assert.equal(L.editable("x", noErc), true);
assert.equal(L.editable("y", noErc), true);
assert.equal(L.editable("name", noErc), false);
assert.equal(L.editable("rotation", noErc), false);

assert.equal(L.editable("name", graphic, sch), false);
assert.equal(L.editable("x", graphic, sch), false);
assert.equal(L.editable("rotation", graphic, sch), false);
assert.equal(L.editable("layer", graphic, sch), false);

assert.equal(L.editable("x", image, sch), true);
assert.equal(L.editable("y", image, sch), true);
assert.equal(L.editable("rotation", image, sch), false, "inline-data image is not rotatable");
assert.equal(L.editable("rotation", assetImage, sch), true, "asset-backed image is rotatable");
assert.equal(L.editable("name", image, sch), false);

assert.equal(L.editable("name", imageMarkup, sch), false);
assert.equal(L.editable("x", imageMarkup, sch), false);
assert.equal(L.editable("rotation", imageMarkup, sch), false);

// 5. Inline / bulk edits via apply().
const touched = new Set();
let res = L.apply(sch, defs, [textStr.id, textFrame.id, note.id, richNote.id, penStroke.id, highlightStroke.id, busEntry.id, noErc.id, graphic.id, image.id, imageMarkup.id], "name", "Updated", {touched});
assert.deepEqual({changed: res.changed, skipped: res.skipped, errors: res.errors}, {changed: 3, skipped: 8, errors: []});
assert.equal(textStr.text, "Updated");
assert.equal(textFrame.text, "Updated");
assert.equal(note.text, "Updated");
assert.equal(richNote.text, "Rich note");
assert.equal(penStroke.text, "Pen stroke");
assert.equal(highlightStroke.text, "Highlight");
assert.ok(touched.has(textStr) && touched.has(textFrame) && touched.has(note) && !touched.has(richNote) && !touched.has(penStroke) && !touched.has(highlightStroke));

// PCB-only fields cannot be applied on schematic docs even via headless apply().
res = L.apply(sch, defs, [textStr.id], "layer", "Top");
assert.equal(res.changed, 0);
assert.equal(res.errors.length, 1);
assert.equal(textStr.layer, undefined);
res = L.apply(sch, defs, [textStr.id], "size", "2mm");
assert.equal(res.changed, 0);
assert.equal(res.errors.length, 1);
assert.equal(textStr.size, undefined);

// Frame titles are capped at 300 chars by model validation.
res = L.apply(sch, defs, [orgFrame.id], "name", "x".repeat(301));
assert.equal(res.changed, 0);
assert.equal(res.skipped, 1);
assert.equal(orgFrame.text, "Power Supply");

// Empty name is rejected.
res = L.apply(sch, defs, [textStr.id], "name", "   ");
assert.equal(res.changed, 0);
assert.match(res.errors[0], /Enter a designator or text/);

// Coordinate edits in mil and mm across placed schematic kinds (including image; graphic/imageMarkup skipped).
res = L.apply(sch, defs, [textStr.id, textFrame.id, note.id, busEntry.id, noErc.id, image.id, graphic.id, imageMarkup.id], "x", "100mil", {unit: "mm"});
assert.deepEqual({changed: res.changed, skipped: res.skipped, errors: res.errors}, {changed: 6, skipped: 2, errors: []});
for (const item of [textStr, textFrame, note, busEntry, noErc, image]) assert.equal(item.x, 2.54);
assert.equal(graphic.x, undefined);
assert.equal(imageMarkup.x, undefined);

res = L.apply(sch, defs, [textStr.id, textFrame.id, note.id, busEntry.id, noErc.id, image.id], "y", "12.5", {unit: "mm"});
assert.equal(res.changed, 6);
for (const item of [textStr, textFrame, note, busEntry, noErc, image]) assert.equal(item.y, 12.5);

// Rotation edits on schematics require 90° steps and only affect canvas-rotatable objects (text strings, bus entries, asset images).
res = L.apply(sch, defs, [busEntry.id, assetImage.id], "rotation", "30");
assert.equal(res.changed, 0);
assert.match(res.errors[0], /90°/);
assert.equal(busEntry.angle, 180);
assert.equal(assetImage.angle, 90);

res = L.apply(sch, defs, [textStr.id, textFrame.id, note.id, busEntry.id, noErc.id, image.id, assetImage.id, graphic.id, imageMarkup.id], "rotation", "-90°");
assert.deepEqual({changed: res.changed, skipped: res.skipped, errors: res.errors}, {changed: 3, skipped: 6, errors: []});
assert.equal(textStr.angle, 270);
assert.equal(busEntry.angle, 270);
assert.equal(assetImage.angle, 270);
assert.equal(image.angle, 90, "inline-data image rotation is untouched");

// Updated schematic still passes full model validation.
A.validate(project);

// 6. PCB List behavior for label items remains intact.
const pcbLabel = {id: A.id(), kind: "label", x: 1, y: 2, text: "PCB", layer: "Silk", size: 1.5, angle: 0};
pcb.items.push(pcbLabel);
const pcbRows = L.rows(pcb, defs, {ids: [pcbLabel.id]});
assert.equal(pcbRows.length, 1);
assert.equal(pcbRows[0].cells.kind, "Text");
assert.equal(pcbRows[0].cells.layer, "Silk");
assert.equal(pcbRows[0].cells.size, 1.5);
assert.equal(L.editable("layer", pcbLabel, pcb), true);
assert.equal(L.editable("size", pcbLabel, pcb), true);
assert.equal(L.apply(pcb, defs, [pcbLabel.id], "size", "2mm").changed, 1);
assert.equal(pcbLabel.size, 2);
assert.equal(L.apply(pcb, defs, [pcbLabel.id], "rotation", "45").changed, 1, "PCB text allows arbitrary rotation");
assert.equal(pcbLabel.angle, 45);

// 7. FIELDS_FOR and columns() hide pcb:true columns on schematic sheets.
assert.ok(L.FIELDS_FOR("image").includes("rotation"));
assert.ok(!L.FIELDS_FOR("graphic").includes("rotation"));
assert.ok(!L.FIELDS_FOR("imageMarkup").includes("rotation"));
L.attach({doc: () => sch, registerAction() {}, on() {}});
const schCols = L.columns().map(f => f.key);
assert.ok(!schCols.some(k => L.FIELDS.find(f => f.key === k)?.pcb), "SCH host hides board-only columns");
for (const k of ["kind", "name", "value", "schNet", "libRef", "footprint", "io", "style", "x", "y", "w", "h", "lineWidth", "schSize", "rotation", "mirrored", "componentKind", "netClass", "locked"])
  assert.ok(schCols.includes(k), "SCH List exposes column " + k);
assert.ok(L.columns("image").some(f => f.key === "rotation"));
assert.ok(!L.columns("graphic").some(f => f.key === "rotation"));
assert.ok(!L.columns("imageMarkup").some(f => f.key === "rotation"));
L.attach({doc: () => pcb, registerAction() {}, on() {}});
assert.ok(L.columns().some(f => f.pcb), "PCB host shows board-only columns");
assert.ok(!L.columns().some(f => f.sch), "PCB host hides schematic-only columns");

// 8. Selection inspector byKind bucketing and IsText / fromItem rich-textframe exclusion.
{
  for (const mod of ["design-query-record", "design-query-parser", "query-fields", "query-exchange", "design-query-context", "design-query-index", "design-query", "query", "pcb-edit"]) require(appFile(mod + ".js"));
  const sf = WafflePCBEdit.sharedFields(sch, [textFrame.id, note.id, penStroke.id]);
  assert.deepEqual(sf.byKind.get("textframe").map(i => i.id), [textFrame.id]);
  assert.deepEqual(sf.byKind.get("note").map(i => i.id).sort(), [note.id, penStroke.id].sort());
  const isTextIds = new Set(WaffleQuery.run(project, sch, "IsText").ids);
  assert.ok(isTextIds.has(textStr.id) && isTextIds.has(textFrame.id) && isTextIds.has(note.id));
  assert.ok(!isTextIds.has(richNote.id) && !isTextIds.has(penStroke.id) && !isTextIds.has(highlightStroke.id), "IsText excludes rich textframes");
  assert.equal(WaffleQuery.fromItem(sch, textFrame, {project}), "IsText");
  assert.equal(WaffleQuery.fromItem(sch, richNote, {project}), "All");
  const rmIsText = WaffleQuery.ruleMatcher("IsText"), rmTf = WaffleQuery.ruleMatcher("Kind = 'textframe'"), rmNote = WaffleQuery.ruleMatcher("Kind = 'note'");
  assert.equal(rmIsText(textFrame), true);
  assert.equal(rmIsText(note), true);
  assert.equal(rmIsText(richNote), false, "ruleMatcher(IsText) excludes rich textframes");
  assert.equal(rmIsText(penStroke), false, "ruleMatcher(IsText) excludes ink textframes");
  assert.equal(rmTf(richNote), false, "ruleMatcher(Kind = 'textframe') excludes rich textframes");
  assert.equal(rmNote(richNote), true, "ruleMatcher(Kind = 'note') matches rich notes");
  assert.deepEqual(WaffleQuery.run(project, sch, "Kind = 'imagemarkup'").ids, [imageMarkup.id]);
}

console.log("PASS sch-list: schematic text strings, text frames, notes, bus entries and No-ERC markers");
