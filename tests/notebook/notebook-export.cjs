"use strict";
const {deq, match, load} = require("../support/format2-test.cjs");
load("model", "parts", "sch-objects", "sch-appearance", "hierarchy", "note-fields", "notebook", "sch-import", "altium-export", "kicad-export", "kicad-schematic");
const p = Waffle.project("Outputs", []), d = p.documents[0]; d.name = "Gain"; d.parameters = {Author: "Bench"};
d.items.push({id: "a1", kind: "textframe", x: 3, y: 4, w: 30, h: 16, border: true, text: "Owner {sheet.Author}", richText: {font: "serif",
  blocks: [{style: "h2", runs: [{type: "text", text: "Owner"}]}, {style: "paragraph", runs: [{type: "field", expression: "sheet.Author", binding: {scope: "sheet", docId: d.id, field: "author"}}]}]}});
const al = WaffleAltiumExport.exportSchematic(p, d), ki = WaffleKiCadSchematic.exportSheet(p, d);
match(al.content, /\|RECORD=28\|[^\r\n]*\|TEXT=Owner~1Bench/); match(ki.content, /\(text_box "Owner\\nBench"/);
const back = WaffleSCH.read("Fixture.SchDoc", null, al.content).documents[0].items.find(v => v.kind === "textframe");
const rawSch = "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0\n|RECORD=31\n"
  + "|RECORD=4|TEXT==Title|LOCATION.X=5|LOCATION.Y=6\n|RECORD=28|TEXT==CurrentDate|LOCATION.X=2|LOCATION.Y=3|CORNER.X=13|CORNER.Y=10";
const imp = WaffleSCH.read("Dates.SchDoc", null, rawSch).documents[0];
deq([al.counts.graphics, back.text, Math.abs(back.w - 30) < .02 && Math.abs(back.h - 16) < .02,
  [al, ki].every(o => o.diagnostics.some(x => JSON.stringify(x).includes("current field values"))),
  imp.items.map(i => [i.richText.blocks[0].runs[0].expression, i.richText.blocks[0].runs[0].binding.docId])],
[1, "Owner\nBench", true, true, [["sheet.Title", imp.id], ["sheet.CurrentDate", imp.id]]]);
console.log("PASS Altium and KiCad static notes and diagnostics, Altium frame round trip and stable special fields");
