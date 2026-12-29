"use strict";
const {deq, load} = require("../support/format2-test.cjs"), {nativeRoundTrip} = require("../support/native-cad.cjs");
load("model", "parts", "sch-objects", "hierarchy", "multichannel", "messages", "erc", "note-fields", "notebook", "edit-selection", "selection-clipboard");
const p = Waffle.project("Notebook compatibility", WaffleParts.catalogue), d = p.documents[0], def = p.library.find(v => v.prefix === "R");
const part = {id: "resistance", kind: "part", def: def.id, link: "test-link", ref: "R1", value: "4k7", x: 12, y: 9, angle: 0};
d.items.push(part, {id: "signal", kind: "netlabel", x: 7, y: 9, text: "REF"}, {id: "wire", kind: "wire", points: [[7, 9], [12, 9]]});
const electrical = prj => ({nets: WaffleHierarchy.compile(prj).nets.map(n => [n.name, n.pins.map(v => [v.part.id, v.pin.number])]),
  erc: WaffleERC.run(prj).messages.filter(v => v.check !== "summary").map(v => [v.check, v.text])});
const before = electrical(p), source = "Threshold {R1.Value}";
const note = {id: "note", kind: "textframe", x: 6, y: 4, w: 40, h: 19, text: source, richText: WaffleNotebook.textBody(source)};
note.richText.blocks[0].runs = WaffleNotebook.parseInline(source, p, d); d.items.push(note);
const reopened = nativeRoundTrip(p), defs = new Map(p.library.map(v => [v.id, v]));
const copy = (ids, tgt = p, tdoc = d) => WaffleEditSelection.prepare(tgt, tdoc, WaffleSelectionClipboard.decode(
  WaffleSelectionClipboard.encode(WaffleEditSelection.capture(d, defs, new Set(ids), false, null, p), "stable-test-origin").data),
new Map(tgt.library.map(v => [v.id, v]))).items;
const together = copy([part.id, note.id]), pair = together.find(i => i.richText).richText.blocks[0].runs[1].binding;
const same = copy([note.id])[0].richText.blocks[0].runs[1], foreign = Waffle.clone(p), ext = copy([note.id], foreign, foreign.documents[0])[0].richText.blocks[0].runs[1];
deq([electrical(p), reopened.documents[0].items.at(-1), electrical(reopened), WaffleNotebook.read(Waffle.validate(reopened)).rows[0].text,
  pair.itemId === together.find(i => i.kind === "part").id && pair.itemId !== part.id, WaffleNoteFields.resolve(p, d, same.expression, same.binding).text,
  ext.binding.detached, WaffleNoteFields.resolve(foreign, foreign.documents[0], ext.expression, ext.binding).broken],
[before, note, before, "Threshold 4k7", true, "4k7", true, true]);
console.log("PASS native 2.0 note load/save, unchanged electrical/ERC results, copied internal bindings and detached external clipboard references");
