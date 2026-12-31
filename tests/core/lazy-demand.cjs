"use strict";
// Lazy demand paths in fresh VM realms: restored schematic appearance fingerprint & calculation clip paste.
const {assert} = require("../support/kernel-test.cjs"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const read = name => String(fs.readFileSync(path.join(__dirname, "../../app", name), "utf8"));
const PAGE = ["kernel/trace/kernel-host.js", "kernel/records/rule-scope-demand.js", "lazy.js", "shared/encoding-crypto/base64.js",
  "shared/geometry-graphics/geometry.js", "shared/encoding-crypto/uuid-v7.js", "kernel/geometry/copper.js",
  "kernel/model/sch-semantics.js", "kernel/model/model.js", "kernel/transactions/commit.js"];
const page = extra => {
  const ctx = vm.createContext({console, TextEncoder, TextDecoder, __waffleUUIDSeed: "dafedcafba0123456789"});
  for (const name of [...PAGE, ...extra]) vm.runInContext(read(name), ctx, {filename: name});
  return {run: code => vm.runInContext(code, ctx), load: names => vm.runInContext(`WaffleLazy.files(${JSON.stringify(names)})`, ctx).forEach(n => vm.runInContext(read(n), ctx, {filename: n}))};
};
const s1 = page(["packages/schematic-authoring/sch-appearance.js"]);
s1.run(`globalThis.project = Waffle.project("Restored"); project.documents = project.documents.filter(d => d.kind === "schematic");
  globalThis.def = {id: "d1", name: "R", symbol: {shapes: [{kind: "line", x1: 0, y1: 0, x2: 1, y2: 0}], pins: []}};
  globalThis.sheet = project.documents.find(d => d.kind === "schematic"); sheet.items.push({id: "i1", kind: "part", def: "d1", x: 0, y: 0});
  sheet.schRestored = {sheet: {}, items: {i1: {symbol: "d1"}}, definitions: {d1: {fingerprint: "x", shapes: [], pins: []}}};`);
s1.load(s1.run("WaffleLazy.validatorsFor(project)")); assert.equal(s1.run("WaffleSchAppearance.displayDef(sheet, sheet.items[0], def)"), s1.run("def"));
require("../support/async-suite.cjs")(async () => {
  const {run, load} = page(["kernel/model/body-models.js", "shell/workbench/edit-selection.js"]);
  run(`globalThis.asked = []; globalThis.WaffleLazy = {...WaffleLazy, need: names => { asked.push(...[].concat(names)); return Promise.resolve(); }};
    globalThis.project = Waffle.project("Target");
    globalThis.clip = {kind: "schematic", doc: "elsewhere", items: [{id: "c1", kind: "textframe", x: 0, y: 0, w: 20, h: 5, text: "R = 1k",
      calculation: {primaryAssertionId: "a1", assertions: [{id: "a1"}]}}], library: [], origin: [0, 0]};`);
  await run("WaffleEditSelection.demand(clip)"); load(run("asked"));
  assert.equal(run(`WaffleEditSelection.prepare(project, project.documents.find(d => d.kind === "schematic"), clip, new Map())`).items.map(i => i.kind).join(), "textframe");
});
