"use strict";
// Online native diagnostics finish at the point of check demand, even with no
// ordinary findings and no marker painter to pull in the worker's dependency.
const assert = require("node:assert/strict");
for (const m of ["project-session", "model", "nav-common", "spatial", "connectivity", "connectivity-live", "pcb-appearance", "pcb-text", "vectorize",
  "pcb-text-rich", "designator-place", "kernel/geometry/mask-openings", "rules", "drc", "drc-findings", "i18n", "checks", "drc-live", "drc-fixes", "drc-view", "problem-marks", "drc-markers", "drc-inspector", "length-tuning", "undo-store", "waivers", "drc-waivers"]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}
const V = WaffleDRCView, K = WaffleChecks, U = WaffleUndoStore, J = WaffleJournal, fixes = WaffleDRCFixes;
const inspector = WaffleDRCInspector, markers = WaffleDRCMarkers, length = WaffleLength;
const deck = id => ({kind:"pcb", id, name:id, outline:[[-10, -10], [20, -10], [20, 20], [-10, 20]], items:[
  {kind:"track", id:"end", layer:"Top", net:"OPEN", width:.25, points:[[0, 0], [3, 0]]}
]});
const sheet = {kind:"schematic", id:"sheet", items:[]};
const defs = new Map(), events = new Map();
const badge = {dataset:{}, textContent:"", setAttribute(name, value) {this[name] = value;}, addEventListener() {}};
const emit = name => {for (const fn of events.get(name) || []) fn();};
let document = deck("first"), panes = [document], project = {}, home = true, requested = 0, release, paint;
function install(...docs) {
  project = {format:"atrium", name:"Native DRC demand", documents:[sheet, ...docs], library:[]};
  U.reset(); J.record(project);
}
const host = {project:() => project, doc:() => panes[0], panes:() => panes.map(d => ({docId:d.id})),
  docById:id => project.documents.find(d => d.id === id), defs:() => defs, units:() => "mm", invalidate() {}, invalidateDocument() {},
  registerAction() {}, addRenderer(fn) {paint = fn;}, info() {},
  on(name, fn) {if (!events.has(name)) events.set(name, []); events.get(name).push(fn);},
  connections:() => WaffleConnectivity.inspect(panes[0], defs)};
const page = require("../support/follow.cjs").page(), {jobs} = page;
globalThis.WaffleStartPage = {isOpen:() => home};
globalThis.WaffleLazy = {modules:() => ["WaffleDRCFixes"], need(name) {
  assert.equal(name, "WaffleDRCFixes"); requested++;
  return new Promise(resolve => {release = () => {
    globalThis.WaffleDRCFixes = fixes;
    resolve(fixes);
  };});
}};
const cold = () => {delete globalThis.WaffleDRCFixes;};
const yieldLoad = async () => {release(); await Promise.resolve();};
const finish = () => {if (page.asked === "paint") page.turn(); page.turn();};
// Every slice of the queued checks.
const settle = () => page.settle();
async function test() {
  install(document); cold();
  globalThis.document = {getElementById:id => id === "status-problems" ? badge : null, addEventListener() {}, removeEventListener() {}};
  globalThis.WafflePrefs = {registerPage() {}};
  WaffleFollowHost.attach(host); K.attach(host); V.attach(host); inspector.attach(host);
  assert.equal(V.check(), null);
  assert.equal(requested, 0, "Home does not demand diagnostics");
  home = false;
  V.setEnabled(false);
  assert.equal(V.check(), null); assert.equal(requested, 0, "disabled Online DRC does not load diagnostics");
  V.setEnabled(true);
  document.ruleCheckSelection = {online:["netAntennae", "courtyard"], batch:[]};
  J.record(project);
  assert.ok(V.check());
  assert.equal(requested, 0, "a disabled online check selection leaves the optional module cold");
  assert.deepEqual(V.violations(document.id), [], "the fixture has no ordinary findings");
  delete document.ruleCheckSelection;
  J.record(project);
  assert.equal(V.check(null, deck("inactive")), null);
  assert.equal(requested, 0, "a board without a pane cannot demand diagnostics");

  assert.equal(V.check(), null); assert.equal(requested, 1);
  panes = [sheet];
  jobs.clear(); await yieldLoad();
  assert.equal(jobs.size, 0, "a departed pane cannot resume the check");
  assert.deepEqual(V.violations(document.id), []);

  cold(); panes = [document];
  assert.equal(V.check(), null); assert.equal(requested, 2);
  V.setEnabled(false);
  jobs.clear(); await yieldLoad();
  assert.equal(jobs.size, 0, "disabling Online DRC cancels a pending publication");

  cold();
  V.setEnabled(true);
  assert.equal(V.check(), null); assert.equal(requested, 3);
  const previous = document;
  document = deck("replacement"); panes = [document]; install(document);
  assert.equal(V.check(), null); assert.equal(requested, 3, "both requests share the module load");
  jobs.clear(); await yieldLoad();
  assert.deepEqual(jobs.keys(), ["online-drc:replacement"]);
  settle();
  const coldFindings = V.violations(document.id);
  assert.ok(coldFindings.some(v => v.type === "netAntennae"), "actual native findings publish with no renderer or further edit");
  assert.deepEqual(V.violations(previous.id), []);
  assert.ok(V.check(), "a subsequent warm online check completes");
  assert.deepEqual(V.violations(document.id), coldFindings, "cold and warm findings agree with the same enabled checks");
  const items = document.items, pane = {docId:document.id};
  const overlay = {}, hit = {};
  const findings = V.violations(document.id);
  let itemReads = 0, eligibilityScans = 0, paints = 0, hits = 0;
  Object.defineProperty(document, "items", {configurable:true, get() {itemReads++; return items;}});
  findings.some = function (...args) {eligibilityScans++; return Array.prototype.some.apply(this, args);};
  globalThis.WaffleDRCMarkers = {
    renderFor() {paints++; return overlay;},
    groupAt() {hits++; return hit;}
  };
  for (let frame = 0; frame < 1000; frame++) {
    assert.equal(paint(document), overlay);
    assert.equal(V.groupAt(pane, frame, frame + 1), hit);
  }
  assert.equal(itemReads, 0, "render and hit gates read committed counters without scanning PCB items");
  assert.equal(eligibilityScans, 0, "drawable findings are checked once at publication, outside camera and pointer frames");
  assert.deepEqual([paints, hits], [1000, 1000], "each ready frame and hit reaches the canonical owner");
  delete findings.some;
  Object.defineProperty(document, "items", {configurable:true, writable:true, value:items});
  console.log("PASS live DRC demand converges after optional diagnostics load and drops cancelled pane and project work");
}
async function manualOnlineSelection() {
  const hasViaStyle = rows => rows.some(v => v.type === "viaStyle" && v.id === "narrow-drill");
  const board = deck("manual-board");
  board.items.push({kind:"via", id:"narrow-drill", net:"VIA", x:5, y:5, diameter:.6, drill:.1, layer:"Multi"});
  const extras = ["netAntennae", "courtyard"];
  board.ruleCheckSelection = {online:extras, batch:[...extras, "viaStyle"]};
  panes = [board]; install(board);
  project.rules = WaffleRules.create();
  project.rules.list.find(r => r.type === "viaStyle").holeMin = .25;
  J.record(project);
  jobs.clear();

  const manual = await V.run();
  assert.equal(manual.complete, true);
  assert.equal(hasViaStyle(manual.violations), false, "the manual report honors its batch settings");
  assert.equal(hasViaStyle(V.violations(board.id)), false, "the immediate publication uses the batch result");
  assert.ok(WaffleFollow.pending("drc", board), "an unseeded online engine queues a same-revision check");
  settle();
  assert.ok(hasViaStyle(V.violations(board.id)), "online-only findings publish without another edit or toggle");
  assert.equal(hasViaStyle(manual.violations), false, "online refresh leaves the manual report intact");
  const complete = V.violations(board.id);
  WaffleFollow.plan("drc", {now:true});
  assert.equal(jobs.size, 0, "a settled journal-backed result does not queue again");

  board.ruleCheckSelection.batch = extras;
  J.record(project);
  const reusable = await V.run();
  assert.ok(hasViaStyle(reusable.violations));
  WaffleFollow.plan("drc", {now:true});
  assert.equal(jobs.size, 0, "a reusable manual seed needs no follow-up check");
  assert.deepEqual(V.violations(board.id), complete, "the reusable seed holds the same findings");

  board.ruleCheckSelection.batch = [...extras, "viaStyle"];
  globalThis.WaffleJournal = undefined;
  try {
    const withoutJournal = await V.run();
    assert.equal(hasViaStyle(withoutJournal.violations), false);
    assert.ok(WaffleFollow.pending("drc", board), "a host without a journal still queues its online check");
    settle();
    assert.ok(hasViaStyle(V.violations(board.id)));
  } finally {globalThis.WaffleJournal = J;}
  console.log("PASS manual batch selection restores online-only findings through WaffleFollow");
}
async function waivedIsNoProblem() {
  const board = deck("waived");
  board.items[0].width = .08;
  panes = [board]; install(board);
  await V.run();
  const width = V.violations(board.id).find(v => v.type === "width"), count = K.problemReport(project).total;
  WaffleDRCWaivers.add(board, width, {note:"checked with the fab"});
  J.record(project);
  await V.run();
  assert.equal(K.problemReport(project).total, count - 1, "a waived violation is no problem");
  assert.deepEqual(K.violations({waived:"only"}).map(v => v.check), ["layout.width"], "and is listed as waived");
  jobs.clear();
  console.log("PASS a violation waived on the board leaves the problems");
}
// One count with one meaning: the batch report, the status bar, Problems and what an agent is told, also of a check
// that online checking leaves out. A waiver of such a check stays valid while only online checking runs.
async function oneCount() {
  const board = deck("one-count");
  board.items[0].width = .08;
  board.items.push({kind:"via", id:"drill", net:"VIA", x:5, y:5, diameter:.6, drill:.1, layer:"Multi"});
  board.ruleCheckSelection = {batch:[], online:["viaStyle", "netAntennae", "clearance"]};
  panes = [board]; install(board);
  project.rules = WaffleRules.create();
  project.rules.list.find(r => r.type === "viaStyle").holeMin = .25;
  J.record(project);
  const same = async result => {
    K.changed(); await Promise.resolve(); // (the status bar answers after the publication)
    const {active, stale, total} = K.problemReport(project), told = K.listed(project);
    assert.deepEqual([active.length + stale.length, told.total, Object.values(told.by_check).reduce((a, b) => a + b, told.stale_waivers.length)], [total, total, total]);
    if (result) assert.equal(result.total, total, "the batch report and the status bar count the same");
    assert.equal(badge["aria-label"], K.t("checks.status.open", {summary:K.t(total === 1 ? "checks.status.one" : "checks.status.many", {count:total})}));
    return told;
  };
  let result = await V.run();
  const told = await same(result);
  assert.ok(told.by_check["layout.viaStyle"] && told.by_check["layout.width"] && told.by_check["layout.netAntennae"], JSON.stringify(told.by_check));
  assert.equal(K.listed(project, {checks:["layout.viaStyle"], limit:1}).items[0].objects[0], "drill");
  const hint = {key:"insights:one", check:"insights.one", source:"insights", severity:"hint", domain:"layout", doc:board.id, text:"A design hint."};
  K.publish(board.id, "insights", [hint], WaffleFindings.make);
  assert.deepEqual([{domains:["layout"]}, {sources:["drc"]}].map(a => K.listed(project, {documents:[board.id], ...a}).total), [result.total + 1, result.total], "the DRC's findings can be asked for alone");
  K.publish(board.id, "insights", [], WaffleFindings.make);
  WaffleDRCWaivers.add(board, result.violations.find(v => v.type === "viaStyle"), {note:"checked with the fab"});
  J.record(project);
  board.items[0].width = .09;
  J.record(project);
  emit("change"); settle();
  assert.deepEqual((await same()).stale_waivers, [], "online checking alone does not settle the waiver");
  jobs.clear();
  console.log("PASS every count of the problems is the same count");
}
async function manualPublicationContinues() {
  const board = deck("manual-publication");
  board.items[0].width = .08;
  board.items.push({kind:"via", id:"drill", net:"VIA", x:5, y:5, diameter:.6, drill:.1, layer:"Multi"});
  const extras = ["netAntennae", "courtyard"];
  board.ruleCheckSelection = {online:extras, batch:[...extras, "viaStyle"]};
  panes = [board]; install(board);
  const R = WaffleRules;
  project.rules = R.create();
  project.rules.list.find(r => r.type === "viaStyle").holeMin = .25;
  project.rules.list.push({id:"length", type:"length", name:"Trace length", comment:"", enabled:true,
    priority:1, scope:WaffleDesignQueryRecord.selector("all"), max:20});
  J.record(project);
  emit("document");

  const savedLazy = globalThis.WaffleLazy;
  globalThis.WaffleDRCMarkers = markers;
  let releaseLength, lengthFails = true, manualNotes;
  globalThis.WaffleLazy = {modules:() => ["WaffleLength"], need(name) {
    assert.equal(name, "WaffleLength");
    // Manual DRC loads the length module its rules use first. Here that load fails once: the
    // manual check still completes and notes the missing module, and does not ask again.
    if (lengthFails) {lengthFails = false; return Promise.reject(Error("Injected length load failure"));}
    return new Promise(resolve => {releaseLength = () => {globalThis.WaffleLength = length; resolve(length);};});
  }};
  const publish = () => ({count:K.problemReport(project).total, busy:badge["aria-busy"], status:badge.textContent,
    state:badge.dataset.state, pending:K.meta(board.id, "drc")?.pending, inspector:inspector.current()});
  const held = [];
  const stop = K.on(() => held.push(publish()));
  const visible = () => V.violations(board.id);
  async function start() {
    delete globalThis.WaffleLength;
    releaseLength = null;
    jobs.clear();
    manualNotes = (await V.run()).notes;
    assert.equal(releaseLength, null, "Manual DRC does not wait on a module that failed to load");
    const original = visible();
    const width = original.find(v => v.type === "width");
    assert.ok(width, "manual result includes the narrow track");
    assert.ok(inspector.open(host, width), "the production Violation inspector is open");
    const before = publish();
    assert.equal(before.busy, "false");
    assert.equal(before.pending, false);
    held.length = 0;
    return {before, original, width};
  }
  async function release() {
    assert.equal(typeof releaseLength, "function", "the real length dependency is waiting");
    releaseLength();
    await Promise.resolve();
    await Promise.resolve();
  }
  try {
    const {before, original, width} = await start();
    assert.ok(manualNotes.some(n => /length module/.test(n)), "the manual result notes the module it ran without");
    settle();
    await Promise.resolve();
    assert.deepEqual(publish(), before, "Problems and the open inspector survive the same-stamp wait");
    assert.equal(visible(), original, "the same-stamp manual marker rows survive a delayed follow-up");
    emit("change"); settle();
    await Promise.resolve();
    assert.deepEqual(publish(), before, "repeated revision notifications preserve publication while waiting");
    await release();
    assert.equal(visible(), original, "an optional module becoming ready retains the manual marker rows until the next result");
    assert.deepEqual(publish(), before);
    settle();
    await Promise.resolve();
    assert.ok(visible().some(v => v.type === "viaStyle"), "the complete online publication adds its missing type");
    assert.equal(publish().count, before.count + 1, "Problems counts the replacement publication");
    assert.ok(held.length && held.every(p => p.busy === "false" && !p.pending && p.count >= before.count),
      "each publication has resolved Problems with its findings");
    assert.equal(inspector.current()?.id, width.id, "the inspector follows the same violation in the replacement");
    assert.ok(visible().includes(inspector.current()), "the pin refers to a finding in the new publication");
    assert.equal(jobs.size, 0);

    await start();
    settle();
    assert.ok(inspector.isOpen());
    board.items[0].width = .25;
    J.record(project);
    emit("change");
    assert.deepEqual(visible(), [], "a committed board edit immediately clears stale findings");
    assert.equal(K.meta(board.id, "drc")?.pending, true);
    // (The problems count follows an edit once the edit's own notifications have run, painted once.)
    await Promise.resolve();
    assert.equal(badge["aria-busy"], "true");
    assert.equal(badge.textContent, "Checking…");
    assert.equal(inspector.isOpen(), false, "an inspector on a genuinely stale finding closes");
    await release();
    settle();
    assert.ok(visible().some(v => v.type === "viaStyle"));
    assert.ok(!visible().some(v => v.type === "width"), "the interrupted follow-up cannot republish the obsolete width finding");
  } finally {
    stop(); inspector.close();
    globalThis.WaffleLength = length; globalThis.WaffleLazy = savedLazy;
    delete globalThis.document; delete globalThis.WafflePrefs;
  }
  console.log("PASS manual DRC rows, Problems and the open inspector persist through a same-revision recheck");
}
async function stagedColdShorts() {
  const board = deck("cold-shorts"), R = WaffleRules, live = WaffleConnectivityLive;
  board.outline = [[-10,-10], [200,-10], [200,300], [-10,300]];
  board.items[0].width = .07;
  const cross = {kind:"track", id:"cross", layer:"Top", net:"SHORT", width:.25, points:[[1,-1],[1,1]]};
  board.items.push(cross);
  for (let k = 0; k < 6000; k++) {
    const x = (k % 60) * 3, y = 6 + Math.floor(k / 60) * 2;
    board.items.push({kind:"track", id:"track-" + k, layer:"Top", net:"OPEN", width:.25, points:[[x,y],[x+1,y]]});
  }
  board.ruleCheckSelection = {online:["netAntennae", "courtyard"]};
  panes = [board]; install(board); emit("document");
  let starts = 0, cancelled = 0, read = false;
  const original = R.drc, {drcSteps} = R;
  let rulesPasses = 0;
  R.drcSteps = (...args) => {rulesPasses++; return drcSteps(...args);};
  R.drc = (...args) => {rulesPasses++; return original(...args);};
  globalThis.WaffleConnectivityLive = {...live, *stages(...args) {
    starts++;
    const work = live.stages(...args);
    let completed = false;
    try {
      const first = work.next();
      assert.equal(first.done, !!read, read ? "the graph a Manual DRC of this board read stands" : "the actual cold graph has more work");
      yield Symbol("next task");
      const result = first.done ? first.value : yield* work;
      completed = true;
      return result;
    } finally {
      if (!completed) {work.return(); cancelled++;}
    }
  }};
  try {
    const key = "online-drc:" + board.id;
    const pending = () => K.meta(board.id, "drc")?.pending;
    const visible = () => V.violations(board.id);
    const signature = list => list.map(v => JSON.stringify(v)).sort();
    const oldShort = original(board,defs,R.defaults(),{project,types:["short"]}).violations[0];
    assert.ok(oldShort, "the cold fixture contains a short before the edit");
    WaffleFollow.plan("drc", {now:true});
    finish();
    assert.equal(starts, 1, "the first scheduled check starts the actual connectivity iterator");
    assert.equal(rulesPasses, 0, "cold connectivity yields before the rules pass");
    assert.equal(pending(), true);
    assert.equal(V.status(), "Checking…");
    assert.deepEqual(visible(), []);

    cross.points = [[2,-1],[2,1]];
    J.record(project); emit("change");
    WaffleFollow.plan("drc", {now:true});
    assert.equal(cancelled, 1, "a committed edit closes the obsolete iterator");
    assert.equal(rulesPasses, 0);
    assert.equal(pending(), true, "no ready receipt comes from the obsolete task");
    for (let i = 0; i < 180 && jobs.has(key); i++) finish();
    assert.equal(jobs.has(key), false);
    // A whole-board pass is the local rules and then the net-scoped rules (#351: drc-online.js full).
    assert.equal(rulesPasses, 2, "the complete graph runs the local and the net-scoped rules once each");
    assert.equal(pending(), false);
    const expected = original(board,defs,R.defaults(),{project,types:V.online().types(board),limit:5000}).violations;
    assert.deepEqual(signature(visible()), signature(expected), "the complete finding set matches a fresh rule pass");
    const newShort = visible().find(v => v.type === "short");
    assert.ok(newShort);
    assert.notDeepEqual(newShort, oldShort, "the published short belongs to the new board revision");

    board.ruleCheckSelection.batch = [...board.ruleCheckSelection.online, "width"];
    J.record(project); emit("change");
    globalThis.document = {getElementById:id => id === "status-problems" ? badge : null, addEventListener() {}, removeEventListener() {}};
    const manual = await V.run();
    assert.ok(manual.complete);
    read = true;
    const held = visible(), manualShort = held.find(v => v.type === "short");
    assert.ok(inspector.open(host, manualShort));
    const status = badge.textContent;
    assert.equal(held.some(v => v.type === "width"), false);
    const before = rulesPasses;
    finish();
    assert.equal(rulesPasses, before, "the same-revision follow-up is still computing its graph");
    assert.equal(visible(), held, "the manual publication stays visible through this yield");
    assert.equal(inspector.current(), manualShort);
    assert.equal(pending(), false);
    assert.equal(badge.textContent, status);
    assert.equal(badge["aria-busy"], "false");
    for (let i = 0; i < 180 && jobs.has(key); i++) finish();
    assert.equal(jobs.has(key), false);
    assert.equal(rulesPasses, before + 2);
    assert.deepEqual(signature(visible()), signature(expected));
    assert.ok(visible().includes(inspector.current()), "the inspector follows the completed short");
  } finally {
    inspector.close();
    delete globalThis.document;
    globalThis.WaffleConnectivityLive = live; Object.assign(R, {drc:original, drcSteps});
  }
  console.log("PASS cold Online DRC yields during connectivity, cancels stale work and publishes the complete findings");
}
function checkRuleScopes() {
  const app = require("../support/app-source-paths.cjs").appFile;
  const saved = globalThis.WaffleLazy;
  require(app("lazy.js")); require(app("project-rules.js")); require(app("polygon-pour.js"));
  const lazy = globalThis.WaffleLazy, reader = globalThis.WaffleDesignQueryRecord;
  globalThis.WaffleDesignQueryRecord=undefined;
  const simple = {languageVersion:1, bindings:[], source:" Object "};
  const scope = {languageVersion:1, bindings:[], source:"track where width < 2 mm"};
  const scoped = (where, extra) => ({version:2, list:[{type:"clearance", scope:where, ...extra}]});
  const cases = [
    [{version:1, nets:{GND:{clearance:.25}}}, true, true],
    [scoped(simple), false, false], [scoped(scope), true, true],
    [scoped(scope, {severity:"off"}), false, true],
    [{...scoped(scope, {set:"Hidden"}), ruleSets:[{name:"hidden", enabled:false}]}, false, true],
    [scoped({source:"object"}), true, false]
  ];
  try {
    for (const [rules, eager, detached] of cases) {
      globalThis.WaffleLazy=lazy;
      assert.equal(lazy.validatorsFor({rules, documents:[]}).includes("WaffleDesignQuery"), eager);
      assert.equal(WafflePolygonPour.queryPending(deck("scope"), {rules}), eager, "eager " + JSON.stringify(rules));
      globalThis.WaffleLazy=undefined;
      assert.equal(WafflePolygonPour.queryPending(deck("scope"), {rules}), detached, "detached " + JSON.stringify(rules));
    }
    assert.equal(lazy.needsRuleQuery(cases[0][0], "schematic"), false);
    globalThis.WaffleDesignQueryRecord=reader;
    assert.equal(WafflePolygonPour.queryPending(deck("scope"), {rules:cases.at(-1)[0]}), true);
  } finally { globalThis.WaffleLazy=saved; globalThis.WaffleDesignQueryRecord=reader; }
  console.log("PASS rule scopes: cold validators and detached pour retain version, disabled-set and severity policy");
}
require("../support/async-suite.cjs")(async () => {
  await test().then(manualOnlineSelection).then(waivedIsNoProblem).then(oneCount).then(manualPublicationContinues).then(stagedColdShorts).then(checkRuleScopes);
  console.log("SHIM-OK");
});
