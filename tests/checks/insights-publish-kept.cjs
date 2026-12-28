"use strict";
// The Insights client (app/packages/insights/insights-ui.js) publishes a pass to the check store
// (app/shell/problems-diagnostics/checks.js) as a change of the list it published before: the findings the
// pass took out and the ones it put in that the client shows (not dismissed). The store then counts only
// those. Seeded random edits of a board (findings appear, go and change), dismissals and their reversal,
// with the real engine, client, journal and store; after each, the client's list must equal one read whole
// from the engine's, each change published must turn the list it names into the one published, and the
// Problems report's kept count and error flag must equal those of the merged list made afresh.
// Run: node tests/checks/insights-publish-kept.cjs   (or scripts/test-jsc.sh insights-publish-kept)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const timers = new Map(), jobs = new Map(), listeners = new Map();
let serial = 0;
globalThis.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, {fn, delay}); return id; };
globalThis.clearTimeout = id => timers.delete(id);
globalThis.WafflePower = {visible: () => true, efficient: () => false, onChange: () => () => {}};
const N = 60;
const track = k => ({kind: "track", id: "t" + k, net: "N" + k, width: .1 + (k % 4) * .05, layer: "Top", points: [[-20 + k * .6, -5], [-20 + k * .6, 5]]});
const board = {kind: "pcb", id: "b", name: "Board", outline: [[-30, -30], [30, -30], [30, 30], [-30, 30]], items: Array.from({length: N}, (_, k) => track(k))};
const project = {format: "atrium", name: "Kept", library: [], documents: [board]};
globalThis.WaffleNavHost = {project: () => project, doc: () => board, panes: () => [{docId: board.id}], docById: id => project.documents.find(d => d.id === id),
  defs: () => new Map(), invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {}, units: () => "mm", info() {},
  on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
  stageEdit(phase, key, fn) { const job = {phase, key, fn}; jobs.set(key, job); return {cancel() { if (jobs.get(key) === job) jobs.delete(key); }}; }};
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "pcb-appearance", "pcb-pours", "altium-rules",
  "pcb-draw", "component-classes", "rules", "signals", "viastack", "polygon-pour", "net-ties", "connectivity", "messages", "erc", "drc", "undo-store",
  "insights", "insights-pcb", "insights-sch", "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks"]) require(P.appFile(m + ".js"));
const U = WaffleUndoStore, J = WaffleJournal, I = WaffleInsights, K = WaffleChecks;
// Two checks of the board's tracks, by net (a pass re-runs them for the nets an edit touched): thin tracks
// and very thin ones.
const thin = (id, below, severity) => I.register({id, kind: "pcb", severity, title: id, why: "test", scope: "net",
  run: (ctx, scope) => ctx.doc.items.filter(i => i.kind === "track" && i.width < below && (!scope || scope.nets.has(i.net)))
    .map(i => ({objects: [i.id], at: i.points[0], net: i.net, message: id + " " + i.id, sig: id}))});
thin("testThinKept", .2, "tip");
thin("testVeryThinKept", .12, "advice");
// The store seen by the client: publish passes through, and each change it is given is checked against the
// list published before and the one published now.
const store = K;
let published = null, changes = 0, whole = 0;
globalThis.WaffleChecks = Object.assign(Object.create(null), store, {
  publish(scope, source, list, adapt, meta, change) {
    if (source === "insights" && scope === "b") {
      if (change && published && change.from === published) {
        const out = new Set(change.gone), put = new Set(change.added);
        const expect = published.filter(x => !out.has(x));
        for (const x of change.added) assert.ok(!expect.includes(x) || out.has(x), "a finding put in was not in the list before");
        assert.deepEqual(new Set(list), new Set([...expect, ...put]), "the change turns the list it names into the one published");
        changes++;
      } else if (list !== published) whole++;
      published = list;
    }
    return store.publish(scope, source, list, adapt, meta, change);
  }});
for (const m of ["canvas-hover", "problem-marks", "insights-ui"]) require(P.appFile(m + ".js"));
const UI = WaffleInsightsUI;
const emit = name => { for (const f of listeners.get(name) || []) f(); };
function settle() {
  for (let guard = 0; guard < 2000; guard++) {
    const t = [...timers][0];
    if (t) { timers.delete(t[0]); t[1].fn(); continue; }
    const job = [...jobs.values()][0];
    if (!job) return;
    jobs.delete(job.key); job.fn(() => true, {timeRemaining: () => 100});
  }
  throw Error("the scheduler does not settle");
}
const edit = fn => { fn(); J.touch(project); J.sync(project); emit("change"); settle(); };
let seed = 11;
const rnd = k => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * k); };
const ours = x => x.check === "testThinKept" || x.check === "testVeryThinKept";
const keys = list => list.filter(ours).map(x => x.key);

U.reset(); J.touch(project); J.sync(project);
settle();
assert.ok(UI.current().some(ours), "the first pass finds the thin tracks");
let next = N, dismissed = 0;
for (let step = 0; step < 300; step++) {
  const op = rnd(10), tracks = board.items.filter(i => i.kind === "track");
  if (op < 6 && tracks.length) { const t = tracks[rnd(tracks.length)]; edit(() => { t.width = [.08, .1, .15, .18, .25][rnd(5)]; }); }
  else if (op === 6) edit(() => { board.items.push(track(next++ % 90)); board.items.at(-1).id = "t" + next; board.items.at(-1).net = "N" + next; });
  else if (op === 7 && tracks.length > 10) { const t = tracks[rnd(tracks.length)]; edit(() => { board.items.splice(board.items.indexOf(t), 1); }); }
  else if (op === 8) {
    // A dismissal: its finding is left out of the list now and whenever an edit brings it back.
    const shown = UI.current().filter(ours);
    if (shown.length) { I.dismiss(project, shown[rnd(shown.length)]); dismissed++; edit(() => {}); }
  } else if (project.insights?.dismissed && Object.keys(project.insights.dismissed).length && rnd(3) === 0) {
    const k = Object.keys(project.insights.dismissed); delete project.insights.dismissed[k[rnd(k.length)]]; edit(() => {});
  } else edit(() => {});
  const list = UI.current(), st = I.store(project);
  const again = UI.engine().list("b").filter(x => !I.isDismissed(st, x));
  assert.deepEqual(keys(list), keys(again), "step " + step + ": the list shown equals the engine's read whole");
  assert.equal(published, list, "step " + step + ": the list shown is the one published");
  const report = store.problemReport(project), active = report.active;
  assert.equal(report.total, active.length, "step " + step + ": the count kept equals the merged list's");
  assert.equal(report.bad, active.some(v => v.severity === "fatal" || v.severity === "error"), "step " + step + ": whether any is an error");
}
assert.ok(dismissed > 10, "dismissals: " + dismissed);
assert.ok(changes > 100, "passes published as a change of the list before: " + changes + " (whole: " + whole + ")");
console.log("PASS insights-publish-kept: " + changes + " passes published as changes, " + whole + " whole; the lists and the report equal a whole re-read");
