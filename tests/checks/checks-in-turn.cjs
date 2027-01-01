"use strict";
// The checks a user asks for (Tools › Design Rule Check, Tools › DFM check, Check Design) run one after the other, in the
// order asked, in the board's own worker (app/packages/drc/drc-view.js inTurn, app/packages/dfm-dfa/dfm-live.js): none
// ends another, each publishes its result, and the status ends with the last. Only Cancel, a newer request of the same
// check, another project or, for the one that runs, an edit ends one. Copper that lands ends none: a check whose copy of
// the board moved asks again in its place. The page's own scheduler, job host, view and DFM check, over the board
// worker's engine in this thread.
// Run: node tests/checks/checks-in-turn.cjs
const assert = require("node:assert/strict");
const page = require("../support/follow.cjs").page({runs: true}), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["i18n", "model", "nav-common", "spatial", "parts", "connectivity", "connectivity-live", "rules", "drc", "drc-findings", "erc-findings", "insights-findings", "drc-pours", "drc-online", "drc-fixes",
  "undo-store", "project-session", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "designator-place", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves", "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "hierarchy", "component-classes", "query", "fab-presets",
  "packages/fab-outputs/presets/jlcpcb", "dfm-findings", "dfm", "job-host", "checks", "drc-worker", "finding-table", "drc-live", "dfm-live", "problem-marks", "drc-view"]) require(appFile(m + ".js"));
const K = WaffleChecks, U = WaffleUndoStore, J = WaffleJournal, V = WaffleDRCView, FP = WaffleFabPresets, events = new Map(), actions = new Map(), none = {getElementById: () => null, addEventListener() {}, removeEventListener() {}};
const emit = (name, ...a) => { for (const fn of events.get(name) || []) fn(...a); };
const copper = x => WafflePCBPours.region([[[30, 30], [x, 30], [x, 38], [30, 38]]], "Bottom", "GND");
const open = name => {
  const p = Waffle.project(name), d = p.documents.find(d => d.kind === "pcb");
  d.outline = [[0, 0], [50, 0], [50, 40], [0, 40]]; d.fabPreset = FP.recordOf(FP.get("jlcpcb-2l"));
  d.pcbDrawing = {annotations: {}, pours: [copper(40)]};
  // Two tracks too near each other (Clearance), one too narrow for the fab (Copper sliver).
  d.items.push({id: "a", kind: "track", layer: "Top", width: .2, net: "A", points: [[5, 5], [15, 5]]}, {id: "b", kind: "track", layer: "Top", width: .2, net: "B", points: [[5, 5.25], [15, 5.25]]},
    {id: "thin", kind: "track", layer: "Top", width: .02, net: "C", points: [[5, 20], [15, 20]]});
  WaffleSignals.attach(p); U.reset(); J.touch(p); J.sync(p);
  return {p, d};
};
let {p: project, d: board} = open("Turn"), told = [], shown = null, jobs = [], asked = [], running = 0, held = null;
const soon = (ms = 1) => new Promise(done => setTimeout(done, ms));
globalThis.window = globalThis; globalThis.document = none; globalThis.WaffleStartPage = {isOpen: () => false};
globalThis.WaffleMessages = {show: (ctx, o) => { shown = {...shown?.group === o.group ? shown : null, ...o}; }, clear(g) { if (g == null || shown?.group === g) shown = null; }, update() {}, open() {}, isOpen: () => true, view: () => "log", detail: () => shown?.group ?? null, follow: job => jobs.push(job)};
globalThis.WaffleLazy = {need: async names => Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names], modules: () => [], pending: () => false};
// The board worker, on this thread. It answers in its own time, one request after the other, and an ended one not at all.
let before = Promise.resolve();
globalThis.WaffleLivePourClient = {check(d, lib, p, still, options) {
  if (options.operation !== "online" && options.operation !== "certificates") asked.push(options.operation);
  running++;
  const answer = before.then(async () => {
    await (held && options.operation !== "online" ? held : soon(2));
    const r = still() && await WaffleDRCWorker.check(p, d, lib, {...options, preferences: {}, from: null}, {reader: J});
    if (!r || !still()) throw Object.assign(Error("The board changed."), {cancelled: true});
    return {...r, worker: 1};
  }).finally(() => { running--; });
  before = answer.catch(() => {});
  return answer;
}};
const host = {project: () => project, doc: () => board, currentId: () => board.id, panes: () => [{docId: board.id}], docById: id => project.documents.find(d => d.id === id), defs: () => new Map(), units: () => "mm",
  revision: () => 0, authoredRevision: () => 0, invalidate() {}, invalidateDocument() {}, registerAction: (id, fn) => actions.set(id, fn), addRenderer() {}, info: text => told.push(text), drag: () => null, selection: () => new Set(),
  connections: () => WaffleConnectivity.inspect(board, new Map()), selectDocument() {}, act() {}, putMoveBack() {}, messageContext: () => ({project}),
  on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); return () => {}; }};
globalThis.WaffleNavHost = host;
const quiet = async () => { for (let n = 0, still = 0; still < 20; n++) { assert.ok(n < 4000, "the work ends"); await soon(); still = running || V.status() ? 0 : still + 1; } };
const change = (fn, detail = {}) => { fn(); J.touch(project); J.sync(project); emit("change", detail); };
const hold = () => { let go; held = new Promise(done => { go = done; }); return () => { held = null; go(); }; };
const DRC = () => V.run(), DFM = () => actions.get("dfm-check")(), batch = () => !!K.meta(board.id, "drc-net")?.batch, fab = () => K.violations({doc: board.id, source: "dfm"}).length;
const said = () => told.filter(t => /violation|^DFM: |Run |Could not/.test(t)).map(t => t.replace(/ · \d+ ms| \(\d+ ms\)/, ""));
const RULES = /rule violations?$/, MADE = /^DFM: [1-9]\d* errors?, /;
const afresh = async () => { change(() => { const k = board.items.findIndex(i => i.id === "a"); board.items[k] = {...board.items[k], width: board.items[k].width + .001}; }); await quiet(); told = []; asked = []; jobs = []; shown = null; assert.ok(!batch() && !fab()); };
const bothSaid = (first, second) => { const s = said(); assert.equal(s.length, 2, JSON.stringify(s)); assert.match(s[0], first); assert.match(s[1], second); assert.ok(batch() && fab(), "both results are kept"); assert.equal(V.status(), null); };

require("../support/async-suite.cjs")(async () => {
  WaffleFollowHost.attach(host); K.attach(host); V.attach(host); await quiet();
  for (const wait of [1, 3, 8]) {
    await afresh();
    const d = DFM(); await soon(wait); const r = DRC();
    await Promise.all([d, r]); await quiet();
    assert.deepEqual(asked, ["dfm", "batch"]); bothSaid(MADE, RULES); assert.equal(shown.group, "DRC");
    await afresh();
    const r2 = DRC(); await soon(wait); const d2 = DFM();
    await Promise.all([r2, d2]); await quiet();
    assert.deepEqual(asked, ["batch", "dfm"]); bothSaid(RULES, MADE); assert.equal(shown.group, "DFM");
  }
  console.log("ok - DFM and Manual DRC run in the order asked, and both results are there");
  {
    // The user's Cancel ends its own check, running or waiting.
    await afresh();
    let go = hold(), d = DFM(); await soon(3); let r = DRC();
    assert.equal(shown.status, "Checking…"); jobs[0].cancel(); go(); await Promise.all([d, r]); await quiet();
    assert.deepEqual([batch(), fab()], [true, 0]); assert.match(said().at(-1), RULES);
    await afresh();
    go = hold(); r = DRC(); await soon(3); d = DFM(); await soon(3); jobs[0].cancel(); await d;
    assert.equal(shown.status, "Run the DFM check to check this revision."); go(); await r; await quiet();
    assert.deepEqual([asked, batch(), fab(), V.status()], [["batch"], true, 0, null]);
    // A newer request of the same check takes the older one's place.
    await afresh();
    go = hold(); d = DFM(); await soon(3); const again = DFM(); await soon(3); assert.equal(shown.status, "Checking…"); go(); await Promise.all([d, again]); await quiet();
    assert.equal(said().length, 1); assert.match(said()[0], MADE); assert.ok(fab());
    await afresh();
    go = hold(); d = DFM(); await soon(3); const one = DRC(), two = DRC(); assert.equal(await one, null); go(); await two; await quiet();
    assert.deepEqual(asked, ["dfm", "batch"]); bothSaid(MADE, RULES);
  }
  console.log("ok - Cancel and a newer request end that check alone");
  {
    // An edit ends the one that runs, and says so; the one that waits checks the board as it is then.
    await afresh();
    let go = hold(), d = DFM(); await soon(3); let r = DRC();
    change(() => { board.items.push({id: "c", kind: "track", layer: "Top", width: .2, net: "D", points: [[5, 5.5], [15, 5.5]]}); }); go(); await d; const result = await r; await quiet();
    assert.equal(fab(), 0); assert.ok(result.violations.some(v => [v.id, v.otherId].includes("c")), "with the edit"); assert.equal(V.status(), null);
    // Copper that lands is no edit: asked again in its place, once.
    await afresh();
    go = hold(); d = DFM(); await soon(3); r = DRC();
    change(() => { board.pcbDrawing.pours = [copper(41)]; }, {source: "pours"}); go(); await Promise.all([d, r]); await quiet();
    assert.deepEqual(asked, ["dfm", "dfm", "batch"]); bothSaid(MADE, RULES);
  }
  console.log("ok - an edit ends the running check only, copper that lands none");
  {
    // Check Design after a check the user asked for: all of it.
    await afresh();
    const d = DFM(), s = await K.checkDesign(host, {domains: ["layout"]}); await d; await quiet();
    assert.ok(s.error >= 2, JSON.stringify(s)); assert.ok(batch() && fab());
    // Another project: nobody waits, and nothing of the old one is said.
    await afresh();
    const go = hold(), d2 = DFM(); await soon(3); const r = DRC(); told = [];
    ({p: project, d: board} = open("Next")); emit("replace"); go();
    assert.equal(await r, null); await d2; await quiet();
    assert.deepEqual([said(), batch(), fab(), V.status()], [[], false, 0, null]);
  }
  console.log("ok - Check Design has every part, and another project ends them all");
  // A board just opened, whose undo journal (WaffleJournal) is still loading: what comes meanwhile finds the check waiting.
  for (const [what, act, left] of [["a tab change", () => emit("document"), 1], ["an edit", () => { board.items.push({id: "late", kind: "track", layer: "Top", width: .02, net: "E", points: [[5, 25], [15, 25]]}); emit("change", {}); }, 1],
    ["its Cancel, then a DRC", () => { jobs[0].cancel(); return DRC(); }, 0]]) {
    await afresh();
    let arrive; const lazy = WaffleLazy, came = new Promise(done => { arrive = done; }).then(() => { globalThis.WaffleJournal = J; globalThis.WaffleUndoStore = U; U.reset(); });
    globalThis.WaffleLazy = {...lazy, modules: () => ["WaffleUndoStore"], need: async names => { if (/Journal|UndoStore/.test(names)) await came; return lazy.need(names); }};
    delete globalThis.WaffleJournal; delete globalThis.WaffleUndoStore;
    const d = DFM(); await soon(3); assert.deepEqual(asked, [], "control: it waits"); V.status(); const other = act(); V.status(); await soon(3); arrive();
    await Promise.all([d, other]); await quiet(); globalThis.WaffleLazy = lazy;
    assert.deepEqual([fab() > 0, batch(), V.status()], [!!left, !left, null], what);
    if (what === "an edit") assert.ok(K.violations({doc: board.id, source: "dfm"}).some(v => v.objects.some(o => o.id === "late")), "with the edit");
  }
  console.log("ok - a check that waits for the undo journal takes an edit, a tab change and its Cancel");
  {
    // Clear DRC markers during a Manual DRC does not leave "Checking…" stuck, and an edit resumes online checks.
    await afresh();
    let go = hold(), r = DRC(); await soon(3);
    actions.get("drc-clear")(); go(); assert.equal(await r, null);
    assert.equal(V.status(), null, "Clear DRC markers during a DRC clears Checking…");
    assert.notEqual(told.at(-1), "Checking…", "the status bar does not stay on Checking…");
    assert.equal(shown, null, "Messages clears the DRC detail");
    change(() => { const k = board.items.findIndex(i => i.id === "a"); board.items[k] = {...board.items[k], width: board.items[k].width + .001}; });
    await quiet(); assert.equal(V.status(), null);
    // Clear DRC markers during a Manual DRC with DFM queued behind it lets DFM run and finish cleanly.
    await afresh();
    go = hold(); r = DRC(); await soon(3); const d = DFM(); await soon(3);
    actions.get("drc-clear")(); go(); await Promise.all([r, d]); await quiet();
    assert.ok(fab() > 0 && !batch() && V.status() === null);
  }
  console.log("ok - Clear DRC markers during a DRC leaves nothing stuck");
});
