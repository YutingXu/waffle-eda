"use strict";
// A sheet's insights (app/packages/insights/insights-ui.js, run in the design worker) read no poured copper: a refill
// that lands leaves the pass and the Fix of a finding as they are. An edit that the refill's own record brings into the
// journal makes both out of date.
// Run: scripts/test-jsc.sh insights-refill   (or node tests/checks/insights-refill.cjs)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs"), timers = new Map(), now = [], framed = [], doc = [];
let serial = 0;
const turn = (set => () => new Promise(resolve => set(resolve, 0)))(globalThis.setTimeout);
globalThis.setTimeout = fn => { timers.set(++serial, fn); return serial; };
globalThis.clearTimeout = id => timers.delete(id);
globalThis.WafflePower = {visible: () => true, efficient: () => false, onChange: () => () => {}};
// As much of a page as the card of a finding needs.
const element = (tag, cls = "", text = "") => ({tag, cls, text, dataset: {}, style: {}, children: [], on: {}, classList: {add() {}},
  append(...rows) { this.children.push(...rows); }, replaceChildren(...rows) { this.children = rows; }, setAttribute() {}, removeAttribute() {}, contains: () => false, matches: () => false,
  querySelector: () => null, addEventListener(name, fn) { (this.on[name] ||= []).push(fn); }, getBoundingClientRect: () => ({left: 0, top: 0, right: 9, bottom: 9, width: 9, height: 9})});
const body = element("body");
const page = {...element("document"), body, getElementById: () => null, querySelector: () => null, documentElement: element("html"), activeElement: null, createElement: tag => element(tag), querySelectorAll: () => []};
// (the kit's card: its parts in a row, and a button that runs what it is given)
globalThis.WaffleUIKit = {button: (text, {run}) => Object.assign(element("button", "", text), {on: {click: [run]}}), badge: text => element("span", "", text),
  popover: ({body, actions}) => ({childNodes: [...body, ...actions], getAttribute: () => ""})};
globalThis.getComputedStyle = () => ({getPropertyValue: () => ""});
globalThis.innerWidth = globalThis.innerHeight = 800;
globalThis.WaffleLayer = {placed: (node, put) => put()};
globalThis.WaffleUIKit = {button: (text, {run}) => Object.assign(element("button", "", text), {run}), section: title => element("section", "", title), badge: text => element("span", "", text),
  popover({body, actions}) { const made = element("div"); made.append(...body, ...actions); return Object.assign(made, {childNodes: made.children, getAttribute: () => ""}); }};
require(P.appFile("i18n.js"));
const sheet = {kind: "schematic", id: "s", name: "Sheet", items: [{kind: "text", id: "a", text: "A", x: 0, y: 0}]};
const board = {kind: "pcb", id: "b", name: "Board", items: [{kind: "track", id: "t", layer: "Top", net: "A", width: 1, points: [[0, 0], [5, 0]]}], pcbDrawing: {annotations: {}, pours: [], pourSignatures: {}}};
const project = {format: "atrium", name: "Refill", library: [], documents: [sheet, board]};
let shown = sheet, revision = 1, authored = 1, copper = 0, edits = 0, asked = 0, answer;
const said = [];
globalThis.WaffleNavHost = {project: () => project, doc: () => shown, panes: () => [], docById: id => project.documents.find(d => d.id === id), defs: () => new Map(), revision: () => revision, authoredRevision: () => authored,
  invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {}, units: () => "mm", info: text => said.push(text), edit() { edits++; return false; },
  on(name, fn, o) { if (name === "document") doc.push(fn); if (name === "change") (o?.frame ? framed : now).push(fn); }};
const paged = require("../support/follow.cjs").page(), {jobs} = paged;
globalThis.WaffleFollowHost.attach(WaffleNavHost);
globalThis.WaffleDesignWorker = {run: () => { asked++; return new Promise(resolve => { answer = resolve; }); }};
for (const m of ["model", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "messages", "erc", "undo-store", "project-session", "insights", "insights-sch", "diagnostics", "i18n", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks", "canvas-hover", "problem-marks"]) require(P.appFile(m + ".js"));
const U = WaffleUndoStore, J = WaffleJournal;
U.reset(); J.touch(project); J.sync(project);
globalThis.document = page; // (the modules above read none)
require(P.appFile("insights-ui.js"));
const UI = WaffleInsightsUI, check = WaffleInsights.enabledChecks("schematic").find(c => c.restoreFix).id;
const announce = detail => { for (const f of now) f(detail); };
const frame = () => { for (const f of framed) f(); };
const edit = text => { sheet.items[0].text = text; J.touch(project); J.sync(project); revision++; authored++; announce({}); frame(); };
const refill = (hidden, named = true) => { // named: false, a refill that says nothing of what it changed and waits to be recorded
  if (hidden) { sheet.items[0].text = hidden; J.touch(project); if (named) J.sync(project); }
  board.pcbDrawing.pours = [{net: "GND", layer: "Top", data: String(++copper)}]; revision++;
  if (named) J.record(project, {doc: board, items: [], fields: ["pcbDrawing", "sourcePourSignature"]}); else J.touch(project, undefined);
  announce({source: "pours"});
};
async function settle() {
  for (let i = 0; i < 30; i++) {
    for (const [id, fn] of [...timers]) { timers.delete(id); fn(); }
    paged.settle();
    await turn();
  }
}
const reply = message => answer({mode: "full", ms: 1, ran: [], notes: [], insights: [{key: "k", check, doc: "s", severity: "tip", title: "T", message, why: "W", objects: ["a"], at: [0, 0], fix: {label: "Fix", command: {type: "rename", from: "A", to: "B"}}}]});
const shows = () => UI.current().map(x => x.message);
const action = (e, name) => e.dataset.action === name ? e : e.children.map(c => typeof c === "object" ? action(c, name) : null).find(Boolean);
const fix = () => { UI.open(UI.current()[0]); action(body, "fix").run({stopPropagation() {}}); };

require("../support/async-suite.cjs")(async () => {
  await settle(); reply("opened"); await settle();
  assert.deepEqual(shows(), ["opened"]);
  asked = 0; edit("one"); await settle();
  for (let i = 0; i < 3; i++) { refill(); frame(); await settle(); }
  reply("one"); await settle();
  assert.deepEqual([asked, shows()], [1, ["one"]], "one request over three refills");
  refill(); frame(); await settle();
  assert.equal(asked, 1, "a finished pass stands");
  fix(); assert.deepEqual([edits, said], [1, []], "its Fix is applied after a refill");

  // The answer comes after the refill that recorded an edit, and before the frame that plans it.
  asked = 0; edit("two"); await settle();
  refill(); refill("hidden"); reply("two"); await settle();
  assert.deepEqual(shows(), ["one"], "findings of the design before the hidden edit are not shown");
  frame(); await settle(); reply("hidden"); await settle();
  assert.deepEqual(shows(), ["hidden"]); assert.equal(asked, 2, "asked again, once");

  refill(); refill("hidden 2"); fix();
  assert.equal(edits, 1, "a Fix of findings from before the hidden edit is not applied"); assert.equal(said.length, 1);

  frame(); await settle(); reply("three"); await settle();
  asked = 0; edit("four"); await settle();
  refill(); refill("hidden 4", false); reply("four"); await settle();
  assert.deepEqual(shows(), ["three"], "nor while the refill waits to be recorded");
  frame(); await settle(); reply("hidden 4"); await settle();
  assert.deepEqual(shows(), ["hidden 4"]);
  refill("hidden 5", false); fix();
  assert.equal(edits, 1); assert.equal(said.length, 2);

  // A pass that began while an edit waited to be recorded: a refill makes its Fix out of date.
  frame(); await settle(); reply("five"); await settle();
  globalThis.WaffleJournal = {...J, projectDocumentVersions: () => null}; // (as the journal answers until then)
  edit("six"); await settle(); globalThis.WaffleJournal = J;
  reply("six"); await settle();
  assert.deepEqual(shows(), ["six"]);
  refill("hidden 6"); fix();
  assert.equal(edits, 1); assert.equal(said.length, 3);

  // The disk brings in a page that no sheet reads, unannounced, and copper lands: the pass would refuse its own result.
  const page = {kind: "notebook", id: "n", name: "Page", items: []}; project.documents.push(page); edit("seven"); await settle(); reply("seven"); await settle();
  asked = 0; edit("eight"); await settle(); assert.equal(asked, 1);
  const disk = J.reconciledVersion(); U.reconcile(project, () => { page.name = "From disk"; }, {doc: page}); assert.notEqual(J.reconciledVersion(), disk);
  refill(); frame(); await settle(); reply("eight"); await settle();
  assert.deepEqual([asked, shows()], [2, ["eight"]], "asked again");

  // A board's pass compares the full revision. A refill that moves it and leaves the journal nothing to record (it
  // failed again on pours that are marked already) starts the pass again.
  if (!WaffleInsights.enabledChecks("pcb").some(c => c.id === "creepage")) WaffleInsights.register({id: "creepage", kind: "pcb", severity: "tip", scope: "doc", title: "C", why: "", run: () => []});
  shown = board; for (const f of doc) f(); await settle(); answer([]); await settle();
  asked = 0; board.items[0].width = 2; edit("nine"); await settle(); assert.equal(asked, 1);
  answer([]); await turn(); await turn(); assert.ok(jobs.has("insights:b"), "answered, and its next slice waits");
  const count = J.documentVersions(board, project).pours;
  revision++; J.record(project, {doc: board, items: [], fields: ["pcbDrawing", "sourcePourSignature"]}); announce({source: "pours"}); frame(); await settle();
  assert.equal(J.documentVersions(board, project).pours, count, "nothing was recorded");
  answer([]); await settle();
  assert.equal(asked, 2, "the board's pass started again"); assert.equal(UI.lastPass().docId, "b");
  assert.ok(!WaffleFollow.pending("insights", board));
  console.log("PASS a sheet's insights and their Fix stand over a refill and not over an edit it records");
}, {exit: true});
