"use strict";
// The diff worker's watchdog (app/packages/history-diff-merge/diff.js inWorker, app/packages/history-diff-merge/diff-worker.js) is a silence timer, not a total
// time limit: the worker posts a {progress} heartbeat at least once a second while it compares, and each
// heartbeat re-arms the 2-minute timer. A slow worker that keeps beating runs to its result (large
// drc: true comparisons were killed at 2 minutes and redone in main-thread slices); a silent one is
// stopped and the comparison falls back to slices.
// Run: node tests/workers/diff-worker.cjs   (Node only: scripts/test-jsc.sh skips it)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {nativeCAD} = require("../support/native-cad.cjs");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "altium-rules", "pcb-draw", "component-classes", "rules", "project-rules", "revision-review", "faults"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
// diff.js finds diff-worker.js beside its own script; the fake Worker stands in for it.
globalThis.document = {currentScript: {src: "file:///atrium/app/packages/history-diff-merge/diff.js"}};
require("../../app/packages/history-diff-merge/diff.js");
delete globalThis.document;
const D = WaffleDiff;
const workers = [];
class FakeWorker {
  constructor(url) { this.url = url; this.sent = []; this.terminated = false; workers.push(this); }
  postMessage(m) { this.sent.push(m); }
  terminate() { this.terminated = true; }
  emit(data) { this.onmessage?.({data}); }
}
globalThis.Worker = FakeWorker;

// A virtual clock for the watchdog's timers.
const real = {setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval};
let clock = 0, seq = 0;
const timers = new Map();
function fake() {
  Object.assign(globalThis, {
    setTimeout: (fn, ms = 0) => { const id = ++seq; timers.set(id, {at: clock + ms, fn}); return id; },
    clearTimeout: id => { timers.delete(id); },
    setInterval: (fn, ms) => { const id = ++seq; timers.set(id, {at: clock + ms, fn, every: ms}); return id; },
    clearInterval: id => { timers.delete(id); }
  });
}
function advance(ms) {
  const end = clock + ms;
  for (;;) {
    let next = null;
    for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
    if (!next) break;
    const [id, t] = next;
    clock = t.at;
    if (t.every) t.at += t.every; else timers.delete(id);
    t.fn();
  }
  clock = end;
}
const restore = () => { Object.assign(globalThis, real); timers.clear(); };
const settled = p => { let state = "pending"; p.then(() => { state = "resolved"; }, () => { state = "rejected"; }); return () => state; };
const flush = () => new Promise(r => real.setTimeout(r, 0));

const base = nativeCAD("design-diff");
const after = JSON.parse(JSON.stringify(base));
const pcb = after.documents.find(d => d.kind === "pcb"), moved = pcb.items.find(i => i.kind === "part");
moved.x += 2;

require("../support/async-suite.cjs")(async () => {
  // 1. A slow worker that keeps beating: 5 minutes in all, never 2 minutes of silence.
  fake();
  let p = D.compareAsync(base, after, {workerThreshold: 0, validate: false, drc: true});
  const w = workers.at(-1);
  assert.ok(w && w.sent.at(-1)?.before, "the comparison went to the worker");
  const state = settled(p);
  for (let k = 0; k < 5; k++) { advance(60000); w.emit({progress: true}); }
  advance(60000);
  await flush();
  assert.equal(state(), "pending", "five minutes of heartbeats: still running");
  assert.ok(!w.terminated, "the worker was not stopped");
  const result = {summary: {total: 7}, changes: []};
  w.emit({result});
  restore();
  assert.equal(await p, result, "the worker's result arrives");
  assert.ok(w.terminated, "and the finished worker is released");

  // 2. A silent worker: stopped after two minutes, and the comparison runs in main-thread slices.
  fake();
  p = D.compareAsync(base, after, {workerThreshold: 0, validate: false});
  const silent = workers.at(-1);
  advance(119000);
  assert.ok(!silent.terminated, "not before two minutes");
  silent.emit({progress: true});
  advance(119000);
  assert.ok(!silent.terminated, "a heartbeat re-arms the two minutes");
  advance(1500);
  assert.ok(silent.terminated, "two minutes of silence stop it");
  restore();
  const fallback = await p;
  assert.ok(fallback?.changes?.some(c => c.kind === "part.moved"), "the comparison finished in slices instead");

  // 3. diff-worker.js itself beats while it compares: once a second, then the result (equal to compare()).
  const posts = [];
  globalThis.self = {postMessage: m => posts.push(m)};
  const workerDir = path.dirname(require.resolve("../../app/packages/history-diff-merge/diff-worker.js"));
  globalThis.importScripts = (...names) => { for (const n of names) require(path.resolve(workerDir, n)); };
  require("../../app/packages/history-diff-merge/diff-worker.js");
  const now = Date.now;
  let t = now();
  Date.now = () => (t += 250);   // every step takes a quarter of a second
  try { globalThis.self.onmessage({data: {before: base, after, opts: {}}}); } finally { Date.now = now; }
  const beats = posts.filter(m => m.progress).length, last = posts.at(-1);
  assert.ok(beats >= 2, "heartbeats while comparing: " + beats);
  assert.ok(posts.slice(0, -1).every(m => m.progress === true && Object.keys(m).length === 1), "heartbeats carry nothing else");
  assert.ok(last.result, JSON.stringify(last).slice(0, 200));
  const expected = D.compare(base, after);
  assert.deepEqual(last.result.summary, expected.summary);
  assert.deepEqual(last.result.changes, expected.changes, "the worker retains the full changes and their geometry");

  // Each isolated worker has only the scripts loaded by its entry point.
  function coldWorker(entry) {
    // A worker resolves its imports against its own folder.
    const entryDir = path.dirname(require.resolve("../../app/" + entry));
    entry = path.basename(entry);
    const scope = vm.createContext({TextDecoder, TextEncoder, setTimeout() {}}); // no warm-up after an answer
    scope.self = scope;
    scope.importScripts = (...names) => {
      for (const name of names) {
        const filename = path.resolve(entryDir, name);
        vm.runInContext(fs.readFileSync(filename, "utf8"), scope, {filename});
      }
    };
    scope.importScripts(entry);
    return scope;
  }
  const cold = coldWorker("packages/history-diff-merge/diff-worker.js");
  const clear = nativeCAD("design-diff");
  clear.revision = {letter: "A", status: "draft"};
  clear.rules = Waffle.clone(WaffleProjectRules.book(clear));
  const clearance = clear.rules.list.find(rule => rule.type === "clearance");
  clearance.scope = WaffleDesignQueryRecord.selector("net", "VIN");
  clearance.origin = {kind: "import", tool: "Altium", board: clear.documents[1].id};
  const near = Waffle.clone(clear);
  near.documents[1].items.find(item => item.id === "thin").points = [[3.8, 11.12], [9.1, 11.12]];
  // (and copper poured over both nets, which the check reads with modules of its own)
  for (const m of ["pcb-pours", "spatial", "drc-pours"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  near.documents[1].sourcePourSignature = "0".repeat(16);
  near.documents[1].pcbDrawing = {annotations: {}, ...near.documents[1].pcbDrawing, pours: [...near.documents[1].pcbDrawing?.pours || [], WafflePCBPours.region([[[3, 10], [10, 10], [10, 13], [3, 13]]], "Top", "POURED", {})]};
  const newViolations = result => JSON.parse(JSON.stringify(result.changes.filter(change => change.kind === "drc.new")));
  const expectedViolations = newViolations(D.compare(clear, near, {drc: true}));
  assert.ok(expectedViolations.length, "the imported clearance rule reports violations in the editor");
  assert.ok(expectedViolations.some(change => /Poured copper POURED/.test(change.text)), "and what poured copper breaks");
  let coldReply;
  cold.postMessage = reply => { if (!reply.progress) coldReply = reply; };
  for (const opts of [{drc: true}, {drc: true, validate: false}]) {
    await cold.onmessage({data: {before: clear, after: near, opts}});
    assert.ok(coldReply?.result, coldReply?.error || "the cold worker must return a comparison");
    assert.deepEqual(newViolations(coldReply.result), expectedViolations, "the cold worker reports the same new DRC violations");
  }
  await cold.onmessage({data: {before: clear, after: {...near, revision: {letter: "A", status: "invalid"}}}});
  assert.match(coldReply.error, /Board revisions:.*status/);
  const variants = [{id: "v", name: "Lean", parts: {R1: {fitted: "no"}}}];
  await cold.onmessage({data: {before: clear, after: {...near, variants}}});
  assert.match(coldReply.error, /Assembly variants:.*fitted/);

  // A board of several stacks: the worker reads its regions, and the rule check of the two boards is the editor's.
  for (const name of ["stackup", "viastack", "rigid-flex"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
  const split = Waffle.clone(clear), S = WaffleStackup, board = split.documents[1], stack = S.preset(4);
  delete stack.derived; for (const l of stack.layers) if (l.type === "Plane") l.type = "Signal";
  board.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
  stack.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], stack.layers.filter(S.isCopper))}];
  stack.regions = [["main", 0, 30], ["flex", 30, 60]].map(([id, x, X]) => ({id: "r-" + id, name: id, stack: id, points: [[x, 0], [X, 0], [X, 30], [x, 30]]}));
  board.stackup = stack; delete split.rules;
  board.items = [{id: "v", kind: "via", layer: "Multi", net: "A", x: 45, y: 15, diameter: .6, drill: .3}, {id: "t", kind: "track", layer: "Inner 1", net: "B", width: .2, points: [[50, 5], [50, 25]]}];
  for (const [layer, count] of [["Inner 1", 1], ["Top", 0]]) {
    const one = Waffle.clone(split), two = Waffle.clone(split);
    for (const p of [one, two]) p.documents[1].items[1].layer = layer;
    two.documents[1].items[1].points = [[45.45, 5], [45.45, 25]];
    const fresh = coldWorker("packages/history-diff-merge/diff-worker.js");
    let reply; fresh.postMessage = m => { if (!m.progress) reply = m; };
    await fresh.onmessage({data: {before: one, after: two, opts: {drc: true}}});
    assert.ok(reply?.result, reply?.error);
    const said = newViolations(reply.result);
    assert.equal(said.filter(c => /clearance/i.test(JSON.stringify(c))).length, count, "a track beside the via in the flex, on " + layer);
    assert.deepEqual(said, newViolations(D.compare(one, two, {drc: true})));
  }

  // The worker has every file that the import of a revision needs, whatever the format.
  // Third-party fixtures: PiDP-11 (sstallion/PCB-PiDP11IOExpander, BSD-2-Clause) and CutiePi V2.3 (cutiepi-io/cutiepi-board, BSD-3-Clause); see THIRD_PARTY_NOTICES.md.
  for (const file of ["altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc", "altium/pidp11-io-expander/PiDP11IOExpander.SchDoc", "import/demo.kicad_pcb",
    "import/child.kicad_sch", "import/demo-eagle.brd", "import/demo-easyeda-pcb.json", "import/demo-easyeda.epro", "orcad/cutiepi/CutiePi_V2.3-20210409.DSN"]) {
    const reader = coldWorker("packages/history-diff-merge/diff-worker.js"), data = fs.readFileSync(path.join(__dirname, "../fixtures", file)).toString("base64");
    const side = digit => ({blob: digit.repeat(64), files: [{name: path.basename(file), data}]});
    let reply; reader.postMessage = m => { reply = m; };
    await reader.onmessage({data: {history: true, sources: true, before: side("1"), after: side("2")}});
    assert.ok(reply?.result, file + ": " + reply?.error);
    if (/\.PcbDoc$/.test(file)) {   // and the same worker can still check boards of several stacks
      await reader.onmessage({data: {before: split, after: split, opts: {drc: true}}});
      assert.ok(reply?.result && reader.WaffleMaskOpenings, reply?.error || "the stack readers are loaded after an import");
    }
  }

  const route = coldWorker("packages/pcb-routing/route-suggest-worker.js");
  let routeReply;
  route.postMessage = reply => { routeReply = reply; };
  route.onmessage({data: {type: "ping"}});
  assert.equal(routeReply?.type, "ready", routeReply?.message);

  const queryModules = cold.WaffleDesignQueryWorkerModules;
  assert.ok(queryModules?.length, "cold DRC loads the shared query modules");
  const names = Array.from(queryModules, ([name]) => name);
  assert.equal(JSON.stringify(route.WaffleDesignQueryWorkerModules), JSON.stringify(queryModules));
  assert.ok(names.every(name => cold[name] && route[name]), "DRC and route suggestions load every query global");

  // Cold diff worker with notebook markup notes loads NOTEBOOK_READERS.markup.files (mentions-parse before review-comments).
  {
    const markupWorker = coldWorker("packages/history-diff-merge/diff-worker.js");
    const loadedOrder = [];
    const origImport = markupWorker.importScripts;
    markupWorker.importScripts = (...files) => {
      for (const f of files) loadedOrder.push(f);
      return origImport(...files);
    };
    const mBefore = Waffle.clone(base), mAfter = Waffle.clone(base);
    mBefore.documents[0].items.push({id: "stk1", kind: "textframe", x: 10, y: 10, w: 20, h: 15, sticky: true, text: "Check @alice"});
    mAfter.documents[0].items.push({id: "stk1", kind: "textframe", x: 10, y: 10, w: 20, h: 15, sticky: true, text: "Check @bob"});
    let mReply;
    markupWorker.postMessage = reply => { if (!reply.progress) mReply = reply; };
    await markupWorker.onmessage({data: {before: mBefore, after: mAfter, opts: {validate: false}}});
    assert.ok(mReply?.result, mReply?.error || "cold worker compares markup notes without error");
    const idxMentions = loadedOrder.findIndex(f => /mentions-parse\.js$/.test(f));
    const idxReview = loadedOrder.findIndex(f => /review-comments\.js$/.test(f));
    assert.ok(idxMentions >= 0 && idxReview > idxMentions, "NOTEBOOK_READERS.markup loads mentions-parse before review-comments");
    assert.ok(markupWorker.WaffleMentionsParse && markupWorker.WaffleReviewComments, "mentions-parse and review-comments globals loaded in cold worker");
  }

  // The native Git worker reads one verified folder per revision.
  const fixtures = path.join(__dirname, "../fixtures"), manifest = "Sensor Board.waffle";
  const files = {}, objects = {};
  for (const name of [manifest, "Power.wsch"]) {
    const bytes = fs.readFileSync(path.join(fixtures, "format-2", "golden", name));
    files[name] = WaffleFormat2.sha256(bytes);
    objects[files[name]] = bytes.toString("base64");
  }
  const native = {revision:"working", blob:"native-golden", manifest, files};
  const history = async (sides, request, data = {}) => {
    posts.length = 0;
    await self.onmessage({data:{folder:{bundle:{revisions:sides, objects:{...objects, ...data}}, ...request}}});
    assert.equal(posts.length, 1);
    return posts[0];
  };
  const loaded = await history([native], {project:native.revision});
  assert.equal(loaded.result.value.project.documents[0].items[0].text, "SENSE");
  const missing = {revision:"absent", blob:null};
  assert.equal((await history([missing], {project:missing.revision})).result.value.project, null);

  assert.equal((await history([native], {project:native.revision})).result.value.version, loaded.result.value.version);
  delete globalThis.self; delete globalThis.importScripts;
  console.log("diff-worker: ok (watchdog, sliced fallback, full change parity, verified native revisions)");
});
