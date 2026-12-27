"use strict";
// Design Insights in Efficiency mode, with the real check scheduler (app/shell/problems-diagnostics/checks.js) and the real
// Insights client (app/packages/insights/insights-ui.js): an edit's pass skips the heavy checks, which are then owed
// (the Insights engine's state, not the journal stamp) and run by a delayed heavy pass. Turning
// Efficiency off before that pass replans and cancels its timer; the owed checks must still run, and
// once nothing is owed no timer stays armed (no idle wake-ups).
// Run: node tests/checks/insights-owed.cjs   (or scripts/test-jsc.sh insights-owed)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const timers = new Map(), jobs = new Map(), listeners = new Map(), powerFns = new Set();
let serial = 0, efficient = false;
globalThis.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, {fn, delay}); return id; };
globalThis.clearTimeout = id => timers.delete(id);
globalThis.WafflePower = {visible: () => true, efficient: () => efficient, onChange: fn => { powerFns.add(fn); return () => powerFns.delete(fn); }};
const board = {kind: "pcb", id: "b", name: "Board", outline: [[-15, -15], [15, -15], [15, 15], [-15, 15]], items: [
  {kind: "track", id: "t", net: "B", width: .2, layer: "Top", points: [[-5, 0], [5, 0]]}]};
const project = {format: "atrium", name: "Owed", library: [], documents: [board]};
// The editor host the checks attach to (its stageEdit queue is run by hand below).
globalThis.WaffleNavHost = {project: () => project, doc: () => board, panes: () => [{docId: board.id}], docById: id => project.documents.find(d => d.id === id),
  defs: () => new Map(), invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {}, units: () => "mm", info() {},
  on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
  stageEdit(phase, key, fn) { const job = {phase, key, fn}; jobs.set(key, job); return {cancel() { if (jobs.get(key) === job) jobs.delete(key); }}; }};
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "pcb-appearance", "pcb-pours", "altium-rules",
  "pcb-draw", "component-classes", "rules", "signals", "viastack", "polygon-pour", "net-ties", "connectivity", "messages", "erc", "drc", "undo-store",
  "insights", "insights-pcb", "insights-sch", "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks"]) require(P.appFile(m + ".js"));
const U = WaffleUndoStore, J = WaffleJournal, I = WaffleInsights;
// A heavy check of its own: tracks thinner than .15 mm.
I.register({id: "testHeavyOwed", kind: "pcb", severity: "tip", title: "Thin", why: "test", scope: "net", heavy: true,
  run: (ctx, scope) => ctx.doc.items.filter(i => i.kind === "track" && i.width < .15 && (!scope || scope.nets.has(i.net)))
    .map(i => ({objects: [i.id], at: i.points[0], net: i.net, message: "thin " + i.id, sig: "thin"}))});
for (const m of ["canvas-hover", "problem-marks", "insights-ui"]) require(P.appFile(m + ".js"));
const UI = WaffleInsightsUI;
const emit = name => { for (const f of listeners.get(name) || []) f(); };
const power = () => { for (const f of powerFns) f({visible: true, efficient}); };
// Every timer but the Efficiency-mode heavy pass's (8 s), and every queued slice.
function settle() {
  for (let guard = 0; guard < 500; guard++) {
    const t = [...timers].find(([, x]) => x.delay !== 8000);
    if (t) { timers.delete(t[0]); t[1].fn(); continue; }
    const job = [...jobs.values()][0];
    if (!job) return;
    jobs.delete(job.key); job.fn(() => true, {timeRemaining: () => 100});
  }
  throw Error("the scheduler does not settle");
}
const owed = () => [...(UI.engine().state("b")?.owed || [])];
const thin = () => UI.current().some(x => x.check === "testHeavyOwed");
const edit = fn => { fn(); J.touch(project); J.sync(project); emit("change"); settle(); };

U.reset(); J.touch(project); J.sync(project);
settle();
assert.ok(UI.lastPass(), "Insights ran on the board");
assert.ok(!thin() && owed().length === 0, "the first pass runs every check");
// Efficiency on: an edit's pass skips the heavy check, which is then owed, with the delayed pass armed.
efficient = true; power(); settle();
edit(() => { board.items[0].width = .1; });
assert.ok(owed().includes("testHeavyOwed"), "the light pass owes the heavy check: " + owed());
assert.ok(!thin(), "until it runs, its finding is the old one");
assert.ok([...timers.values()].some(t => t.delay === 8000), "the delayed heavy pass is armed");
// Efficiency off before that pass: the replan cancels its timer, and the owed check still runs.
efficient = false; power(); settle();
assert.deepEqual(owed(), [], "nothing is owed once Efficiency is off");
assert.ok(thin(), "the owed heavy check ran: its finding shows");
assert.equal(timers.size + jobs.size, 0, "no timer or slice stays armed (no idle wake-ups)");
emit("change"); settle();
assert.equal(timers.size + jobs.size, 0, "nothing changed and nothing owed: a replan arms nothing");
// The delayed heavy pass in Efficiency mode still clears what it owes, and then nothing stays armed.
efficient = true; power(); settle();
edit(() => { board.items[0].width = .12; });
assert.ok(owed().includes("testHeavyOwed"));
for (const [id, t] of [...timers]) if (t.delay === 8000) { timers.delete(id); t.fn(); }
settle();
assert.deepEqual(owed(), [], "the delayed heavy pass ran the owed check");
assert.equal(timers.size + jobs.size, 0, "and left no timer armed");
// A large board's pass waits for a pause in editing, counted from the last edit: a refill that lands does not lengthen it.
{
  efficient = false; power(); settle();
  const real = WafflePolygonPour, clock = globalThis.performance;
  let at = 1e6;
  globalThis.performance = {now: () => at};
  const change = source => { for (const f of listeners.get("change")) f({source}); };
  const waits = () => [...timers.values()].map(t => t.delay).filter(Boolean); // (0: a plan of the scheduler, where there is no MessageChannel)
  const widen = () => { board.items[0].width += .01; J.touch(project); J.sync(project); };
  try {
    widen(); change("edit");
    assert.deepEqual(waits(), [400], "a small board's pass starts soon");
    settle();
    globalThis.WafflePolygonPour = {...real, large: () => true};
    widen(); change("edit");
    assert.deepEqual(waits(), [3000]);
    at += 1000; widen(); change("pours");
    assert.deepEqual(waits(), [2000], "a refill keeps the end of the pause");
    at += 1000; widen(); change("edit");
    assert.deepEqual(waits(), [3000], "an edit starts it again");
    settle(); at += 9000; widen(); change("pours");
    assert.deepEqual(waits(), [400], "a refill after the pause waits as before");
    settle(); emit("document");
    assert.ok(waits().every(ms => ms !== 3000), "opening a board does not wait");
    settle();
  } finally { globalThis.WafflePolygonPour = real; globalThis.performance = clock; }
}
console.log("PASS insights-owed: heavy checks owed across an Efficiency replan run, and nothing stays armed");
