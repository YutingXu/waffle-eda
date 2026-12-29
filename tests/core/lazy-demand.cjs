"use strict";
// What a path asks the loader for is enough to run it. Each case loads the page's own scripts in a
// fresh context, adds only the files of the modules the path asks for (WaffleLazy.files), and runs it:
//   - opening a project (recovery, a legacy file, a collaborator's snapshot) loads validatorsFor();
//     a part whose Altium appearance was restored paints through WaffleSchAppearance.displayDef(),
//     which fingerprints the symbol with WaffleSourceFile;
//   - pasting or dropping a clip (the editor, Clip History) loads WaffleEditSelection.demand(clip);
//     a calculation block binds its assertions through the calculation records.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = path.join(__dirname, "../../app");
const read = name => String(fs.readFileSync(path.join(app, name), "utf8"));
const PAGE = ["kernel/trace/kernel-host.js", "kernel/records/rule-scope-demand.js", "lazy.js", "shared/encoding-crypto/base64.js", "shared/geometry-graphics/geometry.js", "shared/encoding-crypto/uuid-v7.js", "kernel/geometry/copper.js", "kernel/model/sch-semantics.js", "kernel/model/model.js", "kernel/transactions/commit.js"];
const page = extra => {
  const context = vm.createContext({console, TextEncoder, TextDecoder, __waffleUUIDSeed: "dafedcafba0123456789"});
  for (const name of [...PAGE, ...extra]) vm.runInContext(read(name), context, {filename: name});
  return {context, run: code => vm.runInContext(code, context), load: names => vm.runInContext(`WaffleLazy.files(${JSON.stringify(names)})`, context)
    .forEach(name => vm.runInContext(read(name), context, {filename: name}))};
};

{
  const {run, load} = page(["packages/schematic-authoring/sch-appearance.js"]);
  // A schematic-only project: a board would also ask for the board core, which needs the whole page.
  run(`globalThis.project = Waffle.project("Restored");
    project.documents = project.documents.filter(d => d.kind === "schematic");
    globalThis.def = {id: "d1", name: "R", symbol: {shapes: [{kind: "line", x1: 0, y1: 0, x2: 1, y2: 0}], pins: []}};
    globalThis.sheet = project.documents.find(d => d.kind === "schematic");
    sheet.items.push({id: "i1", kind: "part", def: "d1", x: 0, y: 0});
    sheet.schRestored = {sheet: {}, items: {i1: {symbol: "d1"}}, definitions: {d1: {fingerprint: "x", shapes: [], pins: []}}};`);
  load(run("WaffleLazy.validatorsFor(project)"));
  assert.equal(run("WaffleSchAppearance.displayDef(sheet, sheet.items[0], def)"), run("def"),
    "a restored appearance whose fingerprint differs paints the part's own symbol");
}

require("../support/async-suite.cjs")(async () => {
  const {run, load} = page(["kernel/model/body-models.js", "shell/workbench/edit-selection.js"]);
  run(`globalThis.asked = [];
    globalThis.WaffleLazy = {...WaffleLazy, need: names => { asked.push(...[].concat(names)); return Promise.resolve(); }};
    globalThis.project = Waffle.project("Target");
    globalThis.clip = {kind: "schematic", doc: "elsewhere", items: [{id: "c1", kind: "textframe", x: 0, y: 0, w: 20, h: 5, text: "R = 1k",
      calculation: {primaryAssertionId: "a1", assertions: [{id: "a1"}]}}], library: [], origin: [0, 0]};`);
  await run("WaffleEditSelection.demand(clip)");
  load(run("asked"));
  // Placing the plan keeps the assertions in the rule book, which the open path loads for a board.
  const plan = run(`WaffleEditSelection.prepare(project, project.documents.find(d => d.kind === "schematic"), clip, new Map())`);
  assert.equal(plan.items.map(i => i.kind).join(), "textframe", "the calculation block is ready to place");
});
