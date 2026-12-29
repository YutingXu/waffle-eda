"use strict";
const {eq, deq, load} = require("../support/format2-test.cjs"); load("model", "notebook-output");
const O = WaffleNotebookOutput, simple = {id: "plain", kind: "schematic", items: [{kind: "textframe", text: "$19.99"}]};
const rich = {id: "notes", name: "Instructions", kind: "schematic", items: [{kind: "textframe", richText: {blocks: [{runs: [{type: "text", text: "See R1"}]}]}}]};
const math = {id: "eq", kind: "schematic", items: [{kind: "textframe", math: true, text: "x"}]}, p = {documents: [simple, rich, math]};
deq([O.roots(p, ["plain"]), O.roots(p, []), O.roots(p, ["notes"]), O.roots(p, ["eq"])], [[], [], ["rich-text"], ["math"]]);
rich.items[0].richText.blocks[0].runs.push({type: "math", tex: "x^2"});
for (const kind of ["widget", "calculation", "sticky", "callout"]) {
  const ann = {documents: [{...simple, items: [{kind: "textframe", [kind]: {}}]}]}; deq([O.foreign(ann, {documentId: "plain"}), O.roots(ann)], [["notebook"], []]);
}
for (const [jobs, want] of [[[{kind: "kicad", options: {sheets: false}}, {kind: "pdf", enabled: false}], []], [[{kind: "kicad"}], ["math", "notebook"]],
  [[{kind: "pdf", options: {documents: ["plain"]}}, {kind: "kicad"}], ["math", "notebook"]], [[{kind: "kicad"}, {kind: "pdf", options: {documents: ["notes"]}}], ["math", "rich-text"]]])
  deq(O.job(p, jobs), want);
const calcs = {documents: [simple, {id: "calc", kind: "schematic", items: [{kind: "textframe", calculation: {languageVersion: 1}}]}]};
const tbl = {id: "table", kind: "schematic", items: [{kind: "textframe",
  widget: {type: "table", state: {rows: [{id: "r", part: {kind: "field"}, value: {kind: "calculation", documentId: "calc", blockId: "frequency"}}]}}}]};
const chk = {id: "check", kind: "schematic", items: [{kind: "textframe", widget: {type: "todo", state: {rows: [{threadId: "r"}]}}}]};
const widgets = {documents: [...calcs.documents, tbl, chk]};
deq([O.roots(p, ["notes"]), O.roots(p), O.foreign(p, {documentId: "plain"}), O.foreign(p, {documentId: "INSTRUCTIONS"}), O.foreign(p, {scope: "project", documentId: "plain"}),
  O.roots(calcs, ["plain"]), O.roots(calcs, ["calc"]), O.foreign(calcs), O.job(calcs, [{kind: "kicad"}]), O.job(calcs, [{kind: "pdf"}]),
  O.roots(widgets, ["plain"]), O.roots(widgets, ["table"]), O.roots(widgets, ["check"]), O.job(widgets, [{kind: "pdf", options: {documents: ["plain"]}}, {kind: "pdf", enabled: false}])],
[["math", "rich-text"], ["math", "rich-text"], [], ["math", "notebook"], ["math", "notebook"], [], ["math", "calculations", "calculation-display"], ["calculations"], ["calculations"],
  ["math", "calculations", "calculation-display"], [], ["sheet-widgets", "calculations"], ["sheet-widgets", "review-notes-model"], []]);
const calls = [], scopes = [], resolver = () => {}; globalThis.WaffleLazy = {need: n => (calls.push(n), Promise.resolve(n))};
deq([O.prepare(p, ["plain"]), calls.length, O.prepare(p, ["eq"]) instanceof Promise, calls], [null, 0, true, [["WaffleMath"]]]);
globalThis.WaffleMath = {}; eq(O.prepare(p, ["eq"]), null); O.prepare(p, ["notes"]); deq(calls.at(-1), ["WaffleRichText"]);
globalThis.WaffleRichText = {}; globalThis.WaffleNotebookFonts = {prepareAssets(project, ids, res) { scopes.push({project, ids, resolver: res}); return null; }};
deq([O.prepare(p, ["notes"], resolver), scopes, O.prepare(p, ["plain"], resolver), scopes.length], [null, [{project: p, ids: ["notes"], resolver}], null, 1]);
console.log("PASS on-demand output dependencies for selected math, rich and plain sheets");
