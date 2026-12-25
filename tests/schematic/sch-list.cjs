"use strict";
// Schematic List (app/packages/pcb-editing/pcb-list.js): text strings, text frames, notes,
// bus entries, No-ERC markers, graphics, images — enumeration, filtering, editability and bulk apply.
const assert = require("node:assert/strict");
const {load, defsOf, appFile, miniNode} = require("./support/helpers.cjs");
load(["model", "parts", "sch-objects", "nav-common", "pcb-appearance", "wire-edit", "auto-wire", "edit-selection", "sch-place", "pcb-edit", "pcb-list"]);
const tally = r => [r.changed, r.skipped.length, r.errors];

const A = Waffle, S = WaffleSchObjects, L = WafflePCBList;
const project = A.project("SCH List", WaffleParts.catalogue);
const sch = project.documents.find(d => d.kind === "schematic"), pcb = project.documents.find(d => d.kind === "pcb");
const defs = defsOf(project);

const textStr = {id: A.id(), kind: "label", x: 10, y: 20, text: "Rev A", angle: 90};
const textFrame = S.make("textframe", [30, 40], {w: 25, h: 12, text: "Frame details"});
const orgFrame = S.make("frame", [0, 0], {w: 100, h: 80, text: "Power Supply"});
const note = S.make("textframe", [50, 60], {w: 20, h: 10, text: "Check R1", note: true});
const richNote = {...S.make("textframe", [55, 65], {w: 20, h: 10, text: "Rich note", note: true}), richText: {blocks: [{style: "paragraph", runs: [{text: "Rich note"}]}]}};
const busEntry = S.make("busentry", [70, 80], {angle: 180});
const noErc = S.make("noerc", [90, 100]);
const graphic = {id: A.id(), kind: "graphic", points: [[15, 25], [35, 25]]};
const image = {id: A.id(), kind: "image", x: 12, y: 18, w: 30, h: 20, src: "data:image/png;base64,AAAA", angle: 90};
const assetImage = {id: A.id(), kind: "image", name: "photo.png", x: 14, y: 22, w: 30, h: 20, angle: 90, asset: {sha256: "a".repeat(64), byteLength: 16, mediaType: "image/png"}};
const imageMarkup = {id: A.id(), kind: "imageMarkup", imageId: image.id, shape: "box", at: [100000, 100000], to: [400000, 400000], width: 4000, colour: "#aa3344"};
const penStroke = {...S.make("textframe", [40, 45], {w: 15, h: 8, text: "Pen stroke", note: true}), ink: {brush: "pen", colour: "violet", width: 0.55, at: [0, 0], p: 128, path: [2, 2, 128]}};
const highlightStroke = {...S.make("textframe", [42, 48], {w: 15, h: 8, text: "Highlight", note: true}), ink: {brush: "highlighter", colour: "yellow", width: 2.4, at: [0, 0], p: 128, path: [3, 0, 128]}};

sch.items.push(textStr, textFrame, orgFrame, note, richNote, busEntry, noErc, graphic, image, assetImage, imageMarkup, penStroke, highlightStroke);
A.validate(project);

// 1. SCH_KINDS labels.
for (const [k, lbl] of [["label", "Text"], ["textframe", "Text Frame"], ["note", "Note"], ["busentry", "Bus Entry"], ["noerc", "No ERC"], ["graphic", "Graphic"], ["image", "Image"], ["imageMarkup", "Image Annotation"]])
  assert.equal(L.SCH_KINDS[k], lbl);

// 2. Enumeration and cell metadata.
const all = L.rows(sch, defs), byId = new Map(all.map(r => [r.id, r]));
assert.ok(all.length === sch.items.length && all.every(r => L.SCH_KINDS[r.kind]));
const wantText = {kind: "Text", name: "Rev A", value: "", layer: "", net: "", x: 10, y: 20, width: null, size: undefined, drill: null, rotation: 90, length: null, sheet: sch.name, locked: "No"};
assert.deepEqual(Object.fromEntries(Object.keys(wantText).map(k => [k, byId.get(textStr.id).cells[k]])), wantText);
for (const [item, kind, lbl, name, x, y, rot] of [
  [textFrame, "textframe", "Text Frame", "Frame details", 30, 40, null],
  [orgFrame, "textframe", "Text Frame", "Power Supply", 0, 0, null],
  [note, "note", "Note", "Check R1", 50, 60, null],
  [richNote, "note", "Note", "Rich note", 55, 65, null],
  [busEntry, "busentry", "Bus Entry", "", 70, 80, 180],
  [noErc, "noerc", "No ERC", "", 90, 100, null],
  [graphic, "graphic", "Graphic", "", 15, 25, null],
  [image, "image", "Image", "", 12, 18, null],
  [assetImage, "image", "Image", "", 14, 22, 90],
  [imageMarkup, "imageMarkup", "Image Annotation", "", undefined, undefined, null],
  [penStroke, "note", "Note", "Pen stroke", 40, 45, null],
  [highlightStroke, "note", "Note", "Highlight", 42, 48, null]
]) {
  const row = byId.get(item.id);
  assert.deepEqual([row.kind, row.cells.kind, row.cells.name, row.cells.x, row.cells.y, row.cells.rotation], [kind, lbl, name, x, y, rot]);
}

// 3. Kind & ID filtering.
for (const [opts, ids] of [
  [{kinds: ["label"]}, [textStr.id]], [{kinds: ["textframe"]}, [textFrame.id, orgFrame.id]],
  [{kinds: ["note"]}, [note.id, richNote.id, penStroke.id, highlightStroke.id]], [{kinds: ["busentry"]}, [busEntry.id]],
  [{kinds: ["noerc"]}, [noErc.id]], [{kinds: ["graphic"]}, [graphic.id]], [{kinds: ["image"]}, [image.id, assetImage.id]],
  [{kinds: ["imageMarkup"]}, [imageMarkup.id]], [{ids: [textStr.id, note.id, noErc.id]}, [textStr.id, note.id, noErc.id]],
  [{kinds: ["note", "busentry"]}, [note.id, richNote.id, busEntry.id, penStroke.id, highlightStroke.id]]
]) assert.deepEqual(L.rows(sch, defs, opts).map(r => r.id), ids);

// 4. Editability checks (incl. rich textframes, ink strokes, graphics, images, pcb:true gating).
const checkEdit = (item, doc, cases) => { for (const [f, ok] of cases) assert.equal(L.editable(f, item, doc), ok, `${item.kind}.${f}`); };
checkEdit(textStr, sch, [["name", true], ["x", true], ["y", true], ["rotation", true], ["value", false], ["layer", false], ["size", false]]);
checkEdit(textFrame, undefined, [["name", true], ["x", true], ["y", true], ["rotation", false]]);
checkEdit(note, undefined, [["name", true], ["x", true], ["y", true], ["rotation", false]]);
checkEdit(richNote, undefined, [["name", false], ["x", true]]);
checkEdit(busEntry, sch, [["x", true], ["y", true], ["rotation", true], ["name", false]]);
checkEdit(noErc, undefined, [["x", true], ["y", true], ["name", false], ["rotation", false]]);
checkEdit(graphic, sch, [["name", false], ["x", false], ["rotation", false], ["layer", false]]);
checkEdit(image, sch, [["x", true], ["y", true], ["rotation", false], ["name", false]]);
checkEdit(assetImage, sch, [["rotation", true]]);
checkEdit(imageMarkup, sch, [["name", false], ["x", false], ["rotation", false]]);
for (const special of [
  penStroke, highlightStroke,
  {kind: "textframe", math: true, text: "x=1"}, {kind: "textframe", widget: {type: "todo"}, text: "todo"},
  {kind: "textframe", calculation: {languageVersion: 1}, text: "a=1"}, {kind: "textframe", sticky: {colour: "amber"}, text: "sticky"},
  {kind: "textframe", callout: {colour: "blue"}, text: "callout"}, {kind: "textframe", sketch: true, text: "sketch"}
]) assert.equal(L.editable("name", special, sch), false);

// 5. Inline / bulk edits via apply().
const touched = new Set();
let res = L.apply(sch, defs, [textStr, textFrame, note, richNote, penStroke, highlightStroke, busEntry, noErc, graphic, image, imageMarkup].map(x => x.id), "name", "Updated", {touched});
assert.deepEqual(tally(res), [3, 8, []]);
assert.deepEqual([textStr.text, textFrame.text, note.text, richNote.text, penStroke.text, highlightStroke.text], ["Updated", "Updated", "Updated", "Rich note", "Pen stroke", "Highlight"]);
assert.ok(touched.has(textStr) && touched.has(textFrame) && touched.has(note) && !touched.has(richNote) && !touched.has(penStroke) && !touched.has(highlightStroke));

for (const [f, val, prop] of [["layer", "Top", "layer"], ["size", "2mm", "size"]]) {
  res = L.apply(sch, defs, [textStr.id], f, val);
  assert.ok(res.changed === 0 && res.errors.length === 1 && textStr[prop] === undefined);
}
res = L.apply(sch, defs, [orgFrame.id], "name", "x".repeat(301));
assert.deepEqual([res.changed, res.skipped.length, orgFrame.text], [0, 1, "Power Supply"]);
res = L.apply(sch, defs, [textStr.id], "name", "   ");
assert.ok(res.changed === 0 && /Enter a designator or text/.test(res.errors[0]));

const movable = [textStr, textFrame, note, busEntry, noErc, image];
res = L.apply(sch, defs, [...movable, graphic, imageMarkup].map(x => x.id), "x", "100mil", {unit: "mm"});
assert.deepEqual(tally(res), [6, 2, []]);
assert.ok(movable.every(i => i.x === 2.54) && graphic.x === undefined && imageMarkup.x === undefined);
assert.equal(L.apply(sch, defs, movable.map(x => x.id), "y", "12.5", {unit: "mm"}).changed, 6);
assert.ok(movable.every(i => i.y === 12.5));

res = L.apply(sch, defs, [busEntry.id, assetImage.id], "rotation", "30");
assert.ok(res.changed === 0 && /90°/.test(res.errors[0]) && busEntry.angle === 180 && assetImage.angle === 90);
res = L.apply(sch, defs, [textStr, textFrame, note, busEntry, noErc, image, assetImage, graphic, imageMarkup].map(x => x.id), "rotation", "-90°");
assert.deepEqual(tally(res), [3, 6, []]);
assert.deepEqual([textStr.angle, busEntry.angle, assetImage.angle, image.angle], [270, 270, 270, 90]);
A.validate(project);

// 6. PCB List behavior for label items remains intact.
const pcbLabel = {id: A.id(), kind: "label", x: 1, y: 2, text: "PCB", layer: "Silk", size: 1.5, angle: 0};
pcb.items.push(pcbLabel);
const pcbRows = L.rows(pcb, defs, {ids: [pcbLabel.id]});
assert.deepEqual([pcbRows.length, pcbRows[0].cells.kind, pcbRows[0].cells.layer, pcbRows[0].cells.size], [1, "Text", "Silk", 1.5]);
assert.ok(L.editable("layer", pcbLabel, pcb) && L.editable("size", pcbLabel, pcb));
assert.equal(L.apply(pcb, defs, [pcbLabel.id], "size", "2mm").changed, 1);
assert.equal(L.apply(pcb, defs, [pcbLabel.id], "rotation", "45").changed, 1);
assert.deepEqual([pcbLabel.size, pcbLabel.angle], [2, 45]);

// 7. FIELDS_FOR and columns() hide pcb:true columns on schematic sheets.
assert.ok(L.FIELDS_FOR("image").includes("rotation") && !L.FIELDS_FOR("graphic").includes("rotation") && !L.FIELDS_FOR("imageMarkup").includes("rotation"));
L.attach({doc: () => sch, registerAction() {}, on() {}});
const schCols = L.columns().map(f => f.key);
assert.ok(!schCols.some(k => L.FIELDS.find(f => f.key === k)?.pcb));
for (const k of ["kind", "name", "value", "schNet", "libRef", "footprint", "io", "style", "x", "y", "w", "h", "lineWidth", "schSize", "rotation", "mirrored", "componentKind", "netClass", "locked"])
  assert.ok(schCols.includes(k), "SCH List exposes " + k);
assert.ok(L.columns("image").some(f => f.key === "rotation") && !L.columns("graphic").some(f => f.key === "rotation") && !L.columns("imageMarkup").some(f => f.key === "rotation"));
L.attach({doc: () => pcb, registerAction() {}, on() {}});
assert.ok(L.columns().some(f => f.pcb) && !L.columns().some(f => f.sch));

// 8. Selection inspector byKind bucketing and IsText / fromItem rich-textframe exclusion.
{
  for (const mod of ["design-query-record", "design-query-parser", "query-fields", "query-exchange", "design-query-context", "design-query-index", "design-query", "query", "pcb-edit"]) require(appFile(mod + ".js"));
  const sf = WafflePCBEdit.sharedFields(sch, [textFrame.id, note.id, penStroke.id]);
  assert.deepEqual(sf.byKind.get("textframe").map(i => i.id), [textFrame.id]);
  assert.deepEqual(sf.byKind.get("note").map(i => i.id).sort(), [note.id, penStroke.id].sort());
  const isTextIds = new Set(WaffleQuery.run(project, sch, "IsText").ids);
  assert.ok(isTextIds.has(textStr.id) && isTextIds.has(textFrame.id) && isTextIds.has(note.id));
  assert.ok(!isTextIds.has(richNote.id) && !isTextIds.has(penStroke.id) && !isTextIds.has(highlightStroke.id));
  assert.deepEqual([WaffleQuery.fromItem(sch, textFrame, {project}), WaffleQuery.fromItem(sch, richNote, {project})], ["IsText", "All"]);
  const rmIsText = WaffleQuery.ruleMatcher("IsText"), rmTf = WaffleQuery.ruleMatcher("Kind = 'textframe'"), rmNote = WaffleQuery.ruleMatcher("Kind = 'note'");
  assert.deepEqual([rmIsText(textFrame), rmIsText(note), rmIsText(richNote), rmIsText(penStroke), rmTf(richNote), rmNote(richNote)], [true, true, false, false, false, true]);
  assert.deepEqual(WaffleQuery.run(project, sch, "Kind = 'imagemarkup'").ids, [imageMarkup.id]);
}

// 9. Regression: polygon blanket X/Y apply uses points[0] (matching read) even if item.x/y differ.
{
  const poly = {id: A.id(), kind: "blanket", points: [[10, 20], [30, 20], [30, 35], [10, 35]], text: "P"};
  sch.items.push(poly);
  const row = L.rows(sch, defs, {ids: [poly.id]})[0];
  assert.deepEqual([row.cells.x, row.cells.y], [10, 20]);
  assert.equal(L.apply(sch, defs, [poly.id], "x", "10").changed, 1);
  assert.deepEqual(poly.points[0], [10, 20], "setting X to displayed points[0][0] is a no-op");
  assert.equal(L.apply(sch, defs, [poly.id], "x", "15").changed, 1);
  assert.equal(L.apply(sch, defs, [poly.id], "y", "25").changed, 1);
  assert.deepEqual(poly.points[0], [15, 25]);
  assert.deepEqual(poly.points[2], [35, 40]);
}

// 10. Regression: read-only message names row.item kind ("Note") and Shift+Tab never drops activeC below 0.
{
  const prev = {doc: globalThis.document, ui: globalThis.WaffleUI, sc: globalThis.WaffleShortcut, wt: globalThis.WaffleWindowedTable, opt: globalThis.Option};
  const mkNode = tag => Object.assign(miniNode(tag), {
    closest(sel) {
      const m = sel === "tr[data-r]" ? x => x.tag === "tr" && x.dataset.r != null : sel === "td[data-c]" ? x => x.tag === "td" && x.dataset.c != null : () => false;
      for (let cur = this; cur; cur = cur.parentNode) if (m(cur)) return cur;
      return null;
    },
    querySelector(sel) {
      const m = /tr\[data-r="(\d+)"\] td\[data-c="(\d+)"\]/.exec(sel);
      return m ? this.children.find(c => c.dataset?.r === m[1])?.children.find(c => c.dataset?.c === m[2]) || null : null;
    }
  });
  let tbody = null, infos = [];
  globalThis.Option = function(t, v) { return {text: t, value: v ?? t}; };
  globalThis.document = {createElement: mkNode, body: mkNode("body"), querySelector: () => null, querySelectorAll: () => []};
  globalThis.WaffleUI = {searchField: i => i, nativeButton: () => mkNode("button")};
  globalThis.WaffleShortcut = {render: t => t};
  globalThis.WaffleWindowedTable = (_sc, tb, _cc, p) => {
    tbody = tb;
    return {
      refresh(rows) {
        if (!Array.isArray(rows)) return;
        tb.replaceChildren();
        rows.forEach((r, i) => { const tr = mkNode("tr"); tr.dataset.r = String(i); p(tr, r, i); tb.append(tr); });
      }, scrollTo() {}
    };
  };
  try {
    L.attach({
      project: () => project, doc: () => sch, defs: () => defs, units: () => "mm", revision: () => 1,
      selection: () => new Set([note.id]), select() {}, canvas: () => ({focus() {}}), focusMoved: () => false,
      registerAction() {}, on() {}, info: m => infos.push(m), edit: fn => fn()
    });
    L.open({scope: "all", kind: "note"});
    // Double-click col 0 ("kind", read-only) on a Note row -> reports "Note", not "Text Frame"
    const td0 = tbody.querySelector('tr[data-r="0"] td[data-c="0"]');
    tbody.emit("dblclick", {target: td0});
    assert.ok(infos.at(-1).includes("read-only for Note."), "got: " + infos.at(-1));
    // Double-click col 1 ("name"), commit with Shift+Tab -> moves to col 0 (clamped >= 0), second dblclick works cleanly
    const td1 = tbody.querySelector('tr[data-r="0"] td[data-c="1"]');
    tbody.emit("dblclick", {target: td1});
    const inp = td1.children[0];
    inp.value = "Updated Note";
    inp.emit("keydown", {key: "Tab", shiftKey: true, preventDefault() {}, stopPropagation() {}});
    assert.equal(note.text, "Updated Note");
    assert.equal(tbody.children[0].children[0].id, "pl-active-cell", "Shift+Tab lands on col 0");
    // Re-entering edit on col 0 reports "Note" (row.item) cleanly
    tbody.emit("dblclick", {target: tbody.querySelector('tr[data-r="0"] td[data-c="0"]')});
    assert.ok(infos.at(-1).includes("read-only for Note."));
    L.toggle(false);
  } finally {
    globalThis.document = prev.doc; globalThis.WaffleUI = prev.ui; globalThis.WaffleShortcut = prev.sc;
    globalThis.WaffleWindowedTable = prev.wt; globalThis.Option = prev.opt;
  }
}

console.log("PASS sch-list: schematic text strings, text frames, notes, bus entries and No-ERC markers");
