"use strict";
// The manufacturing check in the editor (app/packages/dfm-dfa/dfm-live.js): Tools › DFM check and Check Design report
// the same problems, with the mask openings the board's output job set plots, and an edit of the board drops them.
// Run: node tests/checks/dfm-live.cjs   (or scripts/test-jsc.sh dfm-live)
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["i18n", "model", "parts", "nav-common", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "designator-place", "board-shape", "hierarchy", "component-classes", "query", "stackup",
  "rules", "polygon-pour", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "diagnostics", "undo-store", "project-session", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks",
  "drc-live", "dfm-live"]) require(appFile(m + ".js"));
const K = WaffleChecks, U = WaffleUndoStore, J = WaffleJournal, FP = WaffleFabPresets, actions = new Map(), changed = [], told = [], asked = [];
const FILES = {WaffleDFM: ["dfm"], WaffleOutputJobs: ["fab-outputs", "output-jobs"]};
globalThis.WaffleMessages = {show: (ctx, o) => told.push(o.title), open() {}};
globalThis.WaffleLazy = {async need(names) {
  asked.push(...[].concat(names));
  for (const n of [].concat(names)) for (const f of FILES[n] || []) require(appFile(f + ".js"));
  return Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names];
}, modules: () => [], pending: () => false};
globalThis.WaffleDRC = {};
globalThis.WaffleDRCView = {async run() { told.push("rules"); }};

const via = (id, x, net) => ({id, kind: "via", x, y: 10, diameter: .6, drill: .3, layer: "Multi", net, maskExpansion: 0});
const board = {id: "b", kind: "pcb", name: "DFM", items: [via("v1", 10, "A"), via("v2", 10.65, "B")], outline: [[0, 0], [50, 0], [50, 40], [0, 40]], grid: .25, notes: [],
  rules: WaffleRules.create(), fabPreset: FP.recordOf(FP.get("jlcpcb-2l"))};
const project = {format: "atrium", name: "P", library: [], documents: [board]};
U.reset(); J.touch(project); J.sync(project);
const host = {project: () => project, doc: () => board, currentId: () => board.id, docById: id => id === board.id ? board : null, defs: () => new Map(), revision: () => 0, authoredRevision: () => 0,
  on(name, fn) { if (name === "change") changed.push(fn); }, registerAction: (id, fn) => actions.set(id, fn), selectDocument() {}, info: text => told.push(text), act() {}, putMoveBack() {}};
WaffleFollowHost.attach(host); K.attach(host);
const webs = () => K.violations({doc: "b", source: "dfm"}).filter(v => v.check === "layout.fab.maskWeb").map(v => v.text);
const byTool = async () => { K.clear("b", "dfm"); await actions.get("dfm-check")(); return webs(); };
const byDesign = async () => { K.clear("b", "dfm"); await K.checkDesign(host, {domains: ["layout"]}); return webs(); };

require("../support/async-suite.cjs")(async () => {
  assert.deepEqual(await byDesign(), [], "tented vias open no mask");
  assert.ok(!asked.includes("WaffleOutputJobs"), "a project with no job set does not load them");
  assert.deepEqual(asked.filter(n => n === "WaffleDRC" || n === "WaffleDFM"), ["WaffleDRC", "WaffleDFM"], "the design rules run first");
  assert.deepEqual(told.filter(x => x === "rules"), ["rules"], "once");
  // The job set opens the vias: both ways read it, in either order.
  project.outputJobs = [{name: "Opened", outputs: [{kind: "gerber", options: {tentVias: false}}]}];
  const design = await byDesign();
  assert.equal(design.length, 2, "one web on each side");
  assert.deepEqual(await byTool(), design);
  assert.ok(told.includes("DFM Check · DFM"));
  // Without a preset of its own the board is checked by the tool alone, and the findings name the preset used.
  delete board.fabPreset;
  assert.deepEqual(await byDesign(), []);
  assert.deepEqual(await byTool(), design);
  assert.equal(K.violations({source: "dfm"})[0].origin.preset, "jlcpcb-2l");
  board.items[0].x -= 1; J.touch(project); J.sync(project);
  for (const fn of changed) fn({});
  assert.deepEqual(K.violations({source: "dfm"}), [], "an edit drops what was found before it");
  // A failed load is told, not thrown.
  const need = WaffleLazy.need;
  WaffleLazy.need = async () => { throw Error("Couldn't load dfm.js"); };
  await actions.get("dfm-check")();
  assert.equal(told.at(-1), "Couldn't load dfm.js");
  WaffleLazy.need = need;
  console.log("PASS dfm-live: both ways to run the manufacturing check agree");
});
