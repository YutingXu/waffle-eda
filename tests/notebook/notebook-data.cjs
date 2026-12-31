"use strict";
const {assert, deq, match, load} = require("../support/format2-test.cjs");
load("model", "sch-objects", "hierarchy", "multichannel", "note-fields", "notebook", "diff", "diff-model", "project-history-summary");
const A = Waffle, N = WaffleNotebook, p = A.project("Review", []), d = p.documents[0];
const part = {id: "r", kind: "part", ref: "R1", def: "library", x: 0, y: 0, value: "4k7"};
const note = {id: "n", kind: "textframe", x: 3, y: 8, w: 45, h: 12, text: "Gain {R1.Value}", richText: N.textBody("")};
const equation = {id: "e", kind: "textframe", x: 1, y: 17, w: 30, h: 10, math: true, text: "R_1"};
d.items.push(part); note.richText.blocks[0].runs = N.parseInline("Gain {R1.Value}", p, d); d.items.push(note, equation);
const p2 = A.clone(p); p2.documents[0].items[0].value = "8k2"; p2.documents[0].items[2].text = "R_1\\,";
const diff = WaffleDiff.compare(p, p2, {validate: false}), rows = diff.changes.filter(c => c.category === "notes");
const shared = {...p2, documents: [{...p2.documents[0], items: [p2.documents[0].items[0], note, equation]}, p2.documents[1]]};
const pre = [N.validate(note.richText), N.bodyText(note.richText, p, d).text, N.read(p).total, WaffleDiff.compare(p, shared, {validate: false}).changes.some(c => c.kind === "note.fields")];
const q = A.clone(p); q.documents[0].items = q.documents[0].items.filter(i => i.id !== "r");
const target = A.sheet("schematic", "Amplifier"); p.documents.push(target); note.richText.blocks[0].runs[1].binding.instanceId = "parent";
const instances = Object.assign(new Map(), {forTarget: (id, _doc, id2) => id2 === "r" ? id + "/amp" : null});
const moved = N.moveBindings(p, d.id, target.id, new Set(["r"]), instances), afterBind = note.richText.blocks[0].runs[1].binding;
const numbered = N.bodyText({blocks: ["number", "number", "paragraph", "number"].map(style => ({style, runs: [{type: "text", text: "test"}]}))}, p, d).text;
const media = A.project("Photo review", []), photo = {id: "photo", kind: "image", x: 1, y: 2, w: 10, h: 5, src: "data:image/png;base64,AAAA", caption: "Bench"};
const markup = {id: "arrow", kind: "imageMarkup", imageId: "photo", shape: "arrow", at: [0, 0], to: [5, 3], colour: "#334455", width: .2};
const legacy = {id: "legacy", kind: "textframe", x: 1, y: 1, w: 8, h: 4, text: "Bench A"}; media.documents[0].items = [photo, markup, legacy];
const later = A.clone(media); later.documents[0].items[0].src = "data:image/png;base64,BBBB"; later.documents[0].items[1].to = [8, 3]; later.documents[0].items[2].text = "Bench B";
const photos = WaffleDiff.compare(media, later, {validate: false}).changes.filter(c => c.category === "notes");
const pin = {...markup, id: "pin", shape: "text", richText: "Test pin"}, rec = N.describe(media, media.documents[0], pin);
const optional = {documents: [{items: [{kind: "textframe", widget: {type: "todo"}}, {kind: "textframe", calculation: {}}, {kind: "textframe", ink: {}}]}]};
deq([...pre, rows.map(c => c.kind).sort(), rows.find(c => c.kind === "note.fields").after.text,
  WaffleDiffModel.create(p, p2, {result: diff}).groups(WaffleDiffModel.fromEngine(diff, p, p2)).at(-1).label,
  WaffleHistorySummary.fromProjects(p, p2, "all").regions.some(r => r.group === "Notes"),
  N.read(q).rows.find(r => r.itemId === "n").fields[0].broken, N.safeURL("javascript:alert(1)"),
  N.validate({blocks: [{style: "paragraph", runs: [{type: "text", text: "test", href: "file:///x"}]}]}), moved.has(note), afterBind.docId, afterBind.instanceId, numbered,
  N.isNote({...legacy, role: "frame"}), photos.length, N.read(media).rows.map(r => r.type), rec.text, rec.fields,
  N.describe(media, media.documents[0], {...pin, richText: N.textBody("Rich pin")}).text, N.contentKinds([p]), N.contentKinds([p, optional]),
  N.contentKinds([{documents: [{items: [{kind: "textframe", widget: {type: "table", state: {tableVersion: 1}}}]}]}])],
[true, "Gain 4k7", 2, true, ["note.fields", "note.formula"], "Gain 8k2", "Notes", true, true, "", false, true, target.id, "parent/amp", "1. test\n2. test\ntest\n1. test",
  false, 3, ["image", "image-markup", "note"], "Test pin", [], "Rich pin", [], ["calculation", "widget", "markup"], ["table", "widget"]]);
match(JSON.stringify(photos), /Image annotation/); assert.doesNotMatch(JSON.stringify(photos), /data:image/);
console.log("PASS notebook field projections, grouped Compare and History, equation sources, MCP pagination and unsafe links");
