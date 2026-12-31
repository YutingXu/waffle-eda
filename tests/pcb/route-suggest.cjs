"use strict";
// Route Suggestions (app/route-suggest*.js, app/packages/pcb-routing/route-habits.js): legality on fixtures, Tab accept as
// one undo step, cycling and partial accept, habits changing suggestions within the rules, reset,
// the Tab key policy in the keymap, and the router's all-layer holes and edges.
// The evaluation against human routing is tests/pcb/route-suggest-eval.cjs (thresholds there).
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const fs = require("node:fs"), path = require("node:path");
globalThis.CFB ??= (() => { try { return require("../../app/shared/encoding-crypto/vendor/cfb.min.js"); } catch { return undefined; } })();
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "viastack", "pcb-pours", "import-link", "connectivity", "net-ties", "rules", "router", "keymap"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
for (const f of ["zip", "altium-rules", "source-file", "sch-import", "pcb-import", "io"]) { try { require(require("../support/app-source-paths.cjs").appFile(f + ".js")); } catch { /* importer optional */ } }
require("../../app/packages/pcb-routing/route-suggest-engine.js"); require("../../app/packages/pcb-routing/route-habits.js"); require("../../app/packages/pcb-routing/route-suggest.js");
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("./autorouter-bench-boards.js");
const H = require("./autorouter.cjs");
const A = globalThis.Waffle, E = globalThis.WaffleRouteSuggestEngine, HB = globalThis.WaffleRouteHabits, RS = globalThis.WaffleRouteSuggest, R = globalThis.WaffleRouter;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check) {
  const end = Date.now() + 1000;
  while (!check() && Date.now() < end) await sleep(10);
  assert.ok(check(), "the route suggestion did not reach the expected state");
}

// A two-layer test board: through-hole pads of net SIG at both ends, Top copper of other nets between.
function board(o = {}) {
  const d = A.sheet("pcb", "Suggest test");
  d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const pad = (id, x, y, net, layer = "Multi", extra = {}) => ({id, kind: "pad", x, y, w: 1.4, h: 1.4, shape: "round", drill: layer === "Multi" ? 0.7 : 0, layer, net, ...extra});
  d.items.push(pad("pa", 5, 15, "SIG", o.layer), pad("pb", 35, 15, "SIG", o.layer));
  if (o.wall) d.items.push({id: "wall", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[20, 3], [20, 27]]});
  for (const it of o.items || []) d.items.push(it);
  return {d, defs: new Map()};
}
const legal = (d, defs, alt, net) => {
  const plan = E.toPlan(alt, {net}), test = {...d, items: [...d.items, ...plan.add]}, ids = new Set(plan.add.map(i => i.id));
  return H.clearanceViolations(test, defs, ids).length + H.outsideOutline(test, ids).length === 0 && E.validate(d, defs, {...alt, net}, {net}).ok;
};

test("a via-only keep-out keeps suggested vias out, and the grid never offers the vias the exact audit rejects", () => {
  // Top pads either side of a Top wall: the route changes layer, and a via-only keep-out (tracks allowed) covers
  // the band where the vias would go.
  const ko = {id: "ko", kind: "graphic", layer: "Keepout", keepout: true, keepoutRestrictions: A.keepoutBits.via, width: 6, points: [[10, 15], [30, 15]]};
  const {d, defs} = board({layer: "Top", wall: true, items: [ko]});
  const r = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", budgetMs: 1e6, alternatives: true}, {});
  assert.ok(r.ok, r.reason);
  const viaAlts = r.alternatives.filter(a => a.viaCount > 0);
  assert.ok(viaAlts.length > 0, "a layer change is still suggested");
  for (const a of r.alternatives) {
    assert.ok(legal(d, defs, a, "SIG"), a.kind);
    for (const v of E.toPlan(a, {net: "SIG"}).add.filter(i => i.kind === "via")) {
      const t = Math.max(0, Math.min(1, (v.x - 10) / 20)), off = Math.hypot(v.x - (10 + 20 * t), v.y - 15);
      assert.ok(off >= 3 + v.diameter / 2, a.kind + " via at " + v.x + ", " + v.y + " is inside the keep-out");
    }
  }
  const rejected = r.notes.filter(n => /via placement/.test(n));
  assert.deepEqual(rejected, [], "searches whose vias the exact audit rejected");
});

test("suggestions on the PiDP-11 fixture are legal (every alternative, independent checker)", () => {
  const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const p = globalThis.WaffleBenchBoards.importFiles(["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(n => [n, new Uint8Array(fs.readFileSync(path.join(dir, n)))]), "PiDP-11");
  const d = p.documents.find(x => x.kind === "pcb"), defs = new Map(p.library.map(x => [x.id, x]));
  const M = require("./route-suggest-eval.cjs");
  const cases = M.cases({d, defs, project: p}).slice(0, 8);
  assert.ok(cases.length >= 6, "cases " + cases.length);
  let alts = 0;
  for (const c of cases) {
    const gone = new Set(c.copper.map(i => i.id)), ripped = {...d, items: d.items.filter(i => !gone.has(i.id))};
    const r = E.suggest(ripped, defs, {net: c.net, from: c.a.at, to: c.b.at, fromLayer: "Top", budgetMs: 600}, {project: p});
    assert.ok(r.ok, c.net + ": " + r.reason);
    for (const a of r.alternatives) { if (a.modify.length) continue; assert.ok(legal(ripped, defs, a, c.net), c.net + " " + a.kind + " is not legal"); alts++; }
    assert.ok(r.alternatives.every(a => a.reasons.length), "every suggestion explains itself");
  }
  assert.ok(alts >= cases.length + 4, "alternatives " + alts);
});

test("walls: the ghost changes layer around Top copper and the alternatives differ", () => {
  const {d, defs} = board({wall: true});
  const r = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top"});
  assert.ok(r.ok);
  for (const a of r.alternatives) if (!a.modify.length) assert.ok(legal(d, defs, a, "SIG"), a.kind);
  assert.ok(r.alternatives.some(a => a.layers.includes("Bottom")));
  const kinds = new Set(r.alternatives.map(a => a.kind)); assert.ok(kinds.size === r.alternatives.length, "no duplicates");
});

// Runs fn with a clock that jumps `ms` at every read: a machine so slow or loaded that any time budget runs out at once.
function withSlowClock(ms, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let t = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => t += ms}});
  try { return fn(); } finally { Object.defineProperty(globalThis, "performance", saved); }
}

test("suggestion budgets count work, not time: the alternatives are the same on a slow clock", () => {
  const {d, defs} = board({wall: true});
  const run = () => JSON.stringify(E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top"}).alternatives.map(a => [a.kind, a.legs, a.vias]));
  const fast = run();
  assert.ok(JSON.parse(fast).length > 1);
  assert.equal(withSlowClock(50, run), fast);
});

test("a suggestion that runs out of work keeps the first alternative only", () => {
  const {d, defs} = board({wall: true});
  const count = budgetMs => E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", budgetMs}).alternatives.length;
  assert.ok(count(undefined) > 1);
  assert.equal(count(0), 1);
});

test("router: unplated holes and board edges block Bottom too", () => {
  const {d, defs} = board({layer: "Bottom", items: [{id: "h", kind: "pad", x: 20, y: 15, w: 1, h: 1, drill: 1, plated: false, layer: "Multi"}]});
  const W = R.world(d, defs), rules = R.core.rulesFor(d);
  assert.equal(R.check(W, rules, {layer: "Bottom", width: 0.25, net: "SIG", points: [[5, 15], [35, 15]]}).ok, false, "a Bottom track through an unplated hole");
  assert.equal(R.check(W, rules, {layer: "Bottom", width: 0.25, net: "SIG", points: [[5, 0.05], [35, 0.05]]}).ok, false, "a Bottom track on the board edge");
  const r = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Bottom", layers: ["Bottom"]});
  assert.ok(r.ok && legal(d, defs, r.alternatives[0], "SIG"));
  assert.ok(r.alternatives[0].length > 30.05, "goes around the hole");
});

test("habits bias the layer and width, inside the rules only", () => {
  const {d, defs} = board();
  const base = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false}).alternatives[0];
  const p = HB.empty();
  for (let i = 0; i < 6; i++) HB.observeInto(p, d, null, {add: [{kind: "track", layer: "Bottom", width: 0.3, net: "N" + i, points: [[0, i], [20, i]]}]});
  const rules = R.core.rulesFor(d), w = rules.width("SIG", "Bottom", [5, 15]);
  const bias = HB.bias(p, "Default", ["Top", "Bottom"]);
  assert.equal(bias.layers.Bottom, 1); assert.equal(bias.dirs.Bottom, "h");
  const learned = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false, bias}).alternatives[0];
  assert.ok(base.layers.includes("Top") && !base.layers.includes("Bottom"), "default stays on the start layer: " + base.layers);
  assert.deepEqual(learned.layers, ["Bottom"], "learned: Bottom");
  assert.ok(legal(d, defs, learned, "SIG"));
  assert.ok(learned.reasons.some(t => /Prefers Bottom .*learned from 6 routes/.test(t)), learned.reasons.join(" | "));
  // A width inside the Width rule is used; one outside is ignored (rules win).
  if (0.3 >= w.min && 0.3 <= w.max) assert.equal(learned.legs[0].width, 0.3);
  const wide = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false, bias: {...bias, width: w.max + 5}}).alternatives[0];
  assert.equal(wide.legs[0].width, w.preferred);
  // Habits never make it illegal: with the wall, the learned route still passes.
  const walled = board({wall: true});
  const a = E.suggest(walled.d, walled.defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", bias: {...bias, layers: {Top: 1, Bottom: 0}}}).alternatives;
  for (const x of a) if (!x.modify.length) assert.ok(legal(walled.d, walled.defs, x, "SIG"));
});

test("learning is enabled by default, respects explicit opt-out, and reset restores the defaults", () => {
  const {d, defs} = board(), store = new Map();
  globalThis.localStorage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
  try {
    assert.equal(HB.enabled(), true);
    globalThis.WafflePref = {get: k => k === "routing.habits" ? false : undefined};
    assert.equal(HB.enabled(), false);
    assert.equal(HB.observe({add:[{kind:"track",net:"SIG",points:[[0,0],[1,0]]}]}, d, defs), false);
    globalThis.WafflePref = {get: k => k === "routing.habits" ? true : undefined};
    for (let i = 0; i < 5; i++) HB.observe({add: [{kind: "track", layer: "Bottom", width: 0.25, net: "N" + i, points: [[0, i], [20, i]]}]}, d, defs, {project: {name: "T"}});
    const p = HB.load({name: "T"});
    assert.equal(p.routes, 5);
    assert.ok(HB.describe(p).join("\n").includes("Bottom 100%"));
    assert.ok(Object.keys(HB.bias(p, "Default", ["Top", "Bottom"])).length > 1);
    HB.reset({name: "T"});
    const q = HB.load({name: "T"});
    assert.equal(q.routes, 0); assert.deepEqual(HB.bias(q, "Default", ["Top", "Bottom"]), {});
    // Corrupt or foreign profiles load as empty; export/import round-trips.
    assert.equal(HB.clean({format: "x", routes: 9}).routes, 0);
    assert.deepEqual(HB.importText(HB.exportText(p)), HB.clean(p));
  } finally { delete globalThis.localStorage; delete globalThis.WafflePref; }
});

// A minimal editor host: one undo step per edit(), airwires from the test board.
const CANVAS = {canvas: true};
function fakeHost(d, defs, wires) {
  const history = [], infos = [], listeners = new Map();
  const emit = event => listeners.get(event)?.forEach(fn => fn());
  const host = {canvas: () => CANVAS, setTool() {}, doc: () => d, defs: () => defs, project: () => ({name: "Fake", documents: [d], library: []}), tool: () => "route", revision: () => history.length,
    view: () => ({scale: () => 20}), connections: () => ({airwires: wires()}), readConnections: async () => ({airwires: wires()}), activeLayer: () => "Top", units: () => "mil",
    edit(fn) { history.push(JSON.stringify(d.items)); fn(); emit("change"); }, undo() { d.items = JSON.parse(history.pop()); emit("change"); },
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); },
    info: t => infos.push(t), redrawOverlay() {}, history, infos};
  return host;
}
const wiresOf = d => () => {
  const pads = d.items.filter(i => i.kind === "pad" && i.net === "SIG");
  const routed = d.items.some(i => i.kind === "track" && i.net === "SIG" && i.points.some(p => Math.hypot(p[0] - 35, p[1] - 15) < 1e-6));
  return routed ? [] : [{net: "SIG", from: [pads[0].x, pads[0].y], to: [pads[1].x, pads[1].y], fromLabel: "pa", toLabel: "pb"}];
};

test("a hover waits for the board's connections, which the pointer never has read in one call", async () => {
  const {d, defs} = board(), h = fakeHost(d, defs, wiresOf(d));
  let known = null, reads = 0, answer;
  Object.assign(h, {connections: () => known, readConnections: () => { reads++; return new Promise(resolve => { answer = resolve; }); }});
  globalThis.WaffleNavHost = h;
  try {
    RS.probe([12, 15]); RS.probe([12.1, 15]); RS.probe([12.2, 15]);
    assert.equal(reads, 1, "one read for all the pointer's moves");
    assert.equal(RS._state.key, "");
    known = {airwires: wiresOf(d)()}; answer(known);
    await until(() => RS._state.key);
    assert.equal(RS._state.query.net, "SIG", "where the pointer is now");
    await until(() => RS.visible());
  } finally { h.tool = () => "select"; RS.probe([0, 0]); RS.stopWorker(); delete globalThis.WaffleNavHost; }
});

test("a moved obstacle invalidates the preview with the same net and endpoints", async () => {
  const {d, defs} = board();
  const wall = {id: "wall", kind: "track", layer: "Top", width: 0.5, net: "GND", points: [[20, 0], [20, 8]], locked: true};
  d.items.push(wall);
  const h = fakeHost(d, defs, wiresOf(d));
  const recording = WaffleDiagnostics.startPerformance();
  globalThis.WaffleNavHost = h;
  try {
    RS.install();
    RS.probe([12, 15]);
    await until(() => RS.visible());
    const old = RS.current(), key = RS._state.key;
    h.edit(() => { wall.points = [[20, 0], [20, 30]]; });
    assert.equal(RS.visible(), false, "an obsolete preview is removed before the new search");
    assert.equal(RS.accept(), false, "an obsolete preview cannot be committed");
    assert.equal(E.validate(d, defs, {...old, net: "SIG"}, {net: "SIG"}).ok, false, "the moved obstacle blocks the old route");
    await until(() => RS.visible());
    const revised = RS.current();
    assert.equal(RS._state.key, key, "the edited board has the same connection endpoints");
    assert.ok(legal(d, defs, revised, "SIG"));
    const built = RS._build(RS._state.query);
    const full = E.suggest(d, defs, {...built.query, budgetMs: 400});
    assert.ok(full.ok);
    assert.deepEqual(revised.legs, full.alternatives[0].legs, "the new preview matches a fresh search on the full board");
    const rows = WaffleDiagnostics.performanceSnapshot().rows;
    assert.equal(rows.find(row => row.component === "routing" && row.operation === "fallback").counts.completed, 2);
    assert.equal(rows.find(row => row.component === "routing" && row.operation === "publish").counts.completed, 2);
  } finally {
    RS.probe(null); RS._state.installed = false; delete globalThis.WaffleNavHost;
    recording.stop();
  }
});

test("one worker serves every connection the pointer passes; it stops only when a search it left does not end", async () => {
  const {d, defs} = board(), {items, ...board0} = d; // a later message leaves the board out: the worker keeps it
  // The connection is crossed at any point of it; three more run beside it.
  const beside = [4, 8, 22].map((y, i) => ({net: "N" + i, from: [5, y], to: [35, y]}));
  const h = fakeHost(d, defs, () => [...wiresOf(d)(), ...beside]), workers = [];
  let efficient = false, loading = true;
  const priorWorker = globalThis.Worker;
  const recording = WaffleDiagnostics.startPerformance();
  globalThis.WaffleNavHost = h;
  globalThis.WafflePower = {visible: () => true, efficient: () => efficient};
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(message) {
      if (message.type === "ping") { if (!loading) this.ready(); }
      else this.suggestion = message;
    }
    ready() { this.onmessage({data: {type: "ready"}}); }
    answer(msg = this.suggestion) {
      this.onmessage({data: {type: "result", id: msg.id, result: E.suggest({...board0, items: msg.items}, defs, msg.query, msg.options)}});
    }
    terminate() { this.stopped = true; }
  };
  try {
    RS.install();
    await sleep(25);
    assert.equal(workers.length, 0, "loading the module starts no worker");
    efficient = true;
    RS.probe([12, 15]);
    await sleep(25);
    assert.equal(workers.length, 0, "Efficiency skips an unstarted hover prediction");
    efficient = false;
    const sent = y => until(() => workers.at(-1)?.suggestion?.query.from[1] === y);
    const counts = operation => WaffleDiagnostics.performanceSnapshot().rows
      .find(row => row.component === "routing" && row.operation === operation).counts;
    // A worker that is still loading its scripts when the pointer moves on is waited for, however long that takes.
    RS.probe([12, 15]); await sent(15);
    RS.probe(null); await sleep(150);
    assert.ok(!workers[0].stopped, "leaving the wire keeps the starting worker");
    loading = false; workers[0].ready();
    workers[0].answer();
    assert.equal(RS.visible(), false, "the answer to a search the pointer left cannot paint");
    assert.equal(counts("compute").cancelled, 1);
    assert.equal(counts("compute").ready, 0, "the late reply is ignored by the recorder as well");
    // Along the other connections, some left before their answer and some after it.
    for (const [y, stay] of [[4, false], [8, true], [22, false], [15, true], [4, true]]) {
      RS.probe([12, y]); await sent(y);
      const left = workers[0].suggestion;
      if (stay) { workers[0].answer(); assert.ok(RS.visible(), "the connection the pointer stays on gets its suggestion"); }
      RS.probe(null);
      if (!stay) { workers[0].answer(left); assert.equal(RS.visible(), false, "a search that was left paints nothing"); }
    }
    await sleep(150);
    assert.deepEqual([workers.length, workers[0].stopped], [1, undefined], "one worker answered them all");
    // A search that does not end: the one waiting behind it goes to a new worker.
    RS.probe([12, 8]); await sent(8);
    RS.probe([12, 15]); await sent(15);
    assert.ok(!workers[0].stopped, "a left search has the time of a search to end");
    await until(() => workers.length === 2 && workers[1].suggestion);
    assert.ok(workers[0].stopped, "then its worker is stopped");
    workers[1].answer();
    assert.ok(RS.visible(), "and the newer search is answered");
    RS.probe([12, 4]); await sent(4); RS.probe(null);
    await until(() => workers[1].stopped);
    assert.equal(workers.length, 2, "with nothing waiting, no worker replaces it");
    efficient = true;
    h.routeSessionNow = () => ({anchor: () => ({point: [5, 15], layer: "Top", anchors: 0, width: 0.3}), state: {net: "SIG"}});
    RS.probe(null);
    await sleep(30);
    assert.equal(workers.length,2,"an active route starts no speculative worker in Efficiency");
    efficient=false; RS.probe(null);
    await until(() => workers[2]?.suggestion);
    assert.equal(workers[2].suggestion.query.net,"SIG","a live route recomputes when normal power resumes");
    const done = operation => { const c = counts(operation); return [c.completed, c.ready]; }, before = done("compute");
    workers[2].answer();
    assert.deepEqual(done("compute"), before.map(n => n + 1));
    assert.equal(counts("publish").completed, before[0] + 1);
  } finally {
    h.routeSessionNow = null; RS.probe(null); RS.stopWorker(); RS._state.installed = false;
    delete globalThis.WaffleNavHost; delete globalThis.WafflePower;
    if (priorWorker) globalThis.Worker = priorWorker; else delete globalThis.Worker;
    recording.stop();
  }
});

// The real worker script in a VM context, behind the Worker the page constructs (#385).
function scriptWorker() {
  const vm = require("node:vm"), dir = path.join(__dirname, "../../app/packages/pcb-routing");
  const scope = vm.createContext({TextDecoder, TextEncoder, console, setTimeout, clearTimeout});
  scope.self = scope;
  scope.importScripts = (...names) => { for (const name of names) { const filename = path.resolve(dir, name); vm.runInContext(fs.readFileSync(filename, "utf8"), scope, {filename}); } };
  scope.importScripts("route-suggest-worker.js");
  return scope;
}
test("a hover posts the board's drawing once per revision and never its 3D bodies; the worker keeps them", async () => {
  const priorWorker = globalThis.Worker, json = m => JSON.stringify(m).length;
  globalThis.WafflePower = {visible: () => true, efficient: () => false};
  const hover = async (h, posts) => {
    const n = posts.length;
    RS.probe(null); RS.probe([12, 15]);
    const end = Date.now() + 20000;
    while (!(posts.length > n && RS.visible()) && Date.now() < end) await sleep(10);
    assert.ok(RS.visible(), "the worker answered the hover");
  };
  // The same board, its drawing and its 3D bodies each carrying 4 KB or 400 KB, as an import does.
  async function hovers(pourText) {
    const {d, defs} = board({wall: true}), posts = [];
    d.pcbDrawing = {pours: [{layer: "Top", data: "A".repeat(pourText)}]};
    d.bodyModels = {body: {data: "B".repeat(pourText)}};
    const h = fakeHost(d, defs, wiresOf(d));
    let scope = null;
    globalThis.Worker = class {
      constructor() { scope = scriptWorker(); scope.postMessage = reply => this.onmessage?.({data: structuredClone(reply)}); }
      postMessage(message) { if (message.type === "suggest") posts.push(message); scope.onmessage({data: structuredClone(message)}); }
      terminate() {}
    };
    globalThis.WaffleNavHost = h;
    try {
      RS.install();
      await hover(h, posts); await hover(h, posts);
      const again = RS.current();
      // A restarted worker (idle stop, error, a newer query waiting too long) has no board yet.
      RS.stopWorker(); await hover(h, posts);
      const restarted = RS.current();
      h.edit(() => {}); await hover(h, posts);
      // A board and a definition sent with a message that is dropped for a newer one before it runs still
      // reach the worker: here a board outline that leaves no room for the route.
      const replies = [], used = [], engine = scope.WaffleRouteSuggestEngine;
      scope.postMessage = reply => replies.push(structuredClone(reply));
      scope.WaffleRouteSuggestEngine = {...engine, suggest: (b, defs, ...rest) => { used.push([...defs.keys()]); return engine.suggest(b, defs, ...rest); }};
      const last = posts.at(-1), q = RS._state.query, built = RS._build(q);
      scope.onmessage({data: structuredClone({...last, id: 901, board: {...built.board, outline: [[0, 0], [1, 0], [1, 1], [0, 1]]}, defs: [{id: "def-901", name: "Dropped"}], defIds: ["def-901"]})});
      scope.onmessage({data: structuredClone({...last, id: 902, board: null, defs: [], defIds: ["def-901"]})});
      const end = Date.now() + 20000;
      while (!replies.some(r => r.id === 902 && !r.partial) && Date.now() < end) await sleep(10);
      return {posts, again, restarted, d, defs, replies, used};
    } finally { RS.probe(null); RS.stopWorker(); RS._state.installed = false; delete globalThis.WaffleNavHost; }
  }
  try {
    const small = await hovers(4000), large = await hovers(400000);
    for (const run of [small, large]) {
      const [first, second, restarted, edited] = run.posts;
      assert.ok(first.board?.pcbDrawing, "the first hover carries the board's drawing");
      assert.ok(!("bodyModels" in first.board), "and not its 3D bodies, which the worker does not read");
      assert.equal(second.board, null, "a second hover on the same revision posts only its copper window");
      assert.deepEqual(second.defs, []);
      assert.ok(edited.board?.pcbDrawing, "an edit sends the board again");
      assert.ok(legal(run.d, run.defs, run.again, "SIG"), "the worker routes the second hover with the board it kept");
      assert.ok(restarted.board?.pcbDrawing, "a restarted worker is sent the board again");
      assert.ok(legal(run.d, run.defs, run.restarted, "SIG"), "and routes with it");
      assert.deepEqual(run.replies.find(r => r.id === 901), {type: "result", id: 901, stale: true});
      assert.equal(run.replies.find(r => r.id === 902 && !r.partial)?.result?.ok, false, "the newest query runs with the board of the dropped one");
      assert.deepEqual(run.used, [["def-901"]], "and with the definition the dropped one carried");
    }
    assert.equal(json(large.posts[1]), json(small.posts[1]), "a hover query's size does not grow with the board's drawing");
    const grown = json(large.posts[0]) - json(small.posts[0]);
    assert.ok(grown > 390000 && grown < 400000, "the first post carries the drawing, not the bodies: " + grown);
  } finally {
    delete globalThis.WafflePower;
    if (priorWorker) globalThis.Worker = priorWorker; else delete globalThis.Worker;
  }
});

test("Tab accepts the whole suggestion as one undo step; Shift+Tab cycles; Escape dismisses", async () => {
  const {d, defs} = board({wall: true});
  const host = fakeHost(d, defs, wiresOf(d)); globalThis.WaffleNavHost = host;
  try {
    RS.probe([12, 15]);                                 // hover the connection line
    await until(() => RS.visible());
    assert.ok(RS.visible(), "ghost shown");
    // Keys: Tab accepts while the ghost shows (it runs before Altium's Tab = routing properties).
    const K = globalThis.WaffleKeymap, st = {kind: "pcb", tool: "route", canvas: true, canProperties: true, interactive: true};
    assert.equal(K.resolve("Tab", st), "route-suggest-accept");
    assert.equal(K.resolve("Shift+Tab", st), "route-suggest-next");
    assert.equal(K.resolve("Escape", st), "route-suggest-dismiss");
    assert.equal(K.resolve("Ctrl+Right", st), "route-suggest-word");
    assert.equal(K.resolve("Tab", {...st, canvas: false}), null, "only on the canvas");
    try {
      K.setBindings("route-suggest-dismiss", ["Alt+K D"]);
      assert.equal(K.resolve("Alt+K D", st), "route-suggest-dismiss");
      assert.equal(K.resolve("Escape", st), "escape", "rebound Escape keeps its ordinary action");
      K.setBindings("toggle-units", ["Tab"]);
      assert.equal(K.resolve("Tab", st), "toggle-units", "user binding takes priority over a suggested route");
    } finally { K.resetCommand("route-suggest-dismiss"); K.resetCommand("toggle-units"); }
    // Preferences › Route Suggestions › Properties key: Always routing properties.
    globalThis.WafflePrefs = {get: k => k === "routing.suggestTab" ? "altium" : undefined};
    assert.equal(K.resolve("Tab", st), "tool-properties");
    assert.equal(K.resolve("Alt+Enter", st), "route-suggest-accept");
    delete globalThis.WafflePrefs;
    const n = RS._state.result.alternatives.length;
    assert.ok(n >= 2, "alternatives " + n);
    const first = RS.current();
    assert.ok(RS.tipRows()[0].text.includes("1/" + n));
    const shown = [...RS.tipRows().map(r => r.text), ...RS._state.result.alternatives.flatMap(a => a.reasons)];
    RS.cycle(1); assert.notEqual(RS.current(), first); assert.ok(RS.tipRows()[0].text.includes("2/" + n)); shown.push(...RS.tipRows().map(r => r.text));
    RS.cycle(-1); assert.equal(RS.current(), first);
    const before = d.items.length;
    assert.ok(RS.accept("all"));
    assert.equal(host.history.length, 1, "one undo step");
    assert.deepEqual([...shown, ...host.infos].filter(t => /\d mm/.test(t)), [], "the board is in mil");
    assert.ok(host.infos.filter(t => /\d mil/.test(t)).length >= 3, host.infos.join(" | "));
    const added = d.items.slice(before);
    assert.ok(added.length >= 2 && added.every(i => i.net === "SIG"));
    assert.ok(legal({...d, items: d.items.slice(0, before)}, defs, first, "SIG"));
    host.undo(); assert.equal(d.items.length, before, "undo removes the whole suggestion");
    // Escape dismisses; the same connection stays dismissed until the pointer finds another.
    RS.probe([12, 15]); await until(() => RS.visible()); assert.ok(RS.visible());
    RS.dismiss(); assert.ok(!RS.visible());
    assert.equal(K.resolve("Tab", st), "tool-properties", "Tab is Altium's again without a ghost");
    RS.probe([12, 15]); await sleep(40); assert.ok(!RS.visible(), "stays dismissed");
  } finally { delete globalThis.WaffleNavHost; RS._state.dismissed = ""; }
});

test("partial accept takes the suggestion to the next bend or via, then Tab takes the rest", async () => {
  const {d, defs} = board({wall: true});
  const host = fakeHost(d, defs, wiresOf(d)); globalThis.WaffleNavHost = host;
  try {
    RS.probe([12, 15.2]); await until(() => RS.visible());
    assert.ok(RS.visible());
    const alt = RS.current(), steps = E.steps(alt), total = alt.length, before = d.items.length;
    assert.ok(steps.length >= 2, "steps " + steps.length);
    RS.accept("word");
    assert.equal(host.history.length, 1);
    assert.ok(RS.visible(), "the rest stays as a ghost");
    const part1 = d.items.slice(before).filter(i => i.kind === "track").reduce((s, t) => s + E.pathLength(t.points), 0);
    assert.ok(part1 > 0 && part1 < total - 1e-6, "part " + part1 + " of " + total);
    let guard = 0;
    while (RS.visible() && guard++ < 20) RS.accept(guard % 2 ? "word" : "all");
    const all = d.items.slice(before).filter(i => i.kind === "track").reduce((s, t) => s + E.pathLength(t.points), 0);
    assert.ok(Math.abs(all - total) < 1e-3, "all of it: " + all + " vs " + total);
    assert.equal(d.items.slice(before).filter(i => i.kind === "via").length, alt.viaCount);
  } finally { delete globalThis.WaffleNavHost; }
});

test("length targets: a short connection is tuned into the band; over the band is refused", () => {
  const {d, defs} = board();
  const r = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", layers: ["Top"], length: {min: 36, max: 37, offset: 0}});
  assert.ok(r.ok, r.reason);
  const a = r.alternatives[0];
  assert.ok(a.tuned && a.length >= 36 - 1e-6 && a.length <= 37 + 1e-6, "tuned to " + a.length);
  assert.ok(legal(d, defs, a, "SIG"));
  const over = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", layers: ["Top"], length: {min: 10, max: 20, offset: 0}});
  assert.equal(over.ok, false); assert.match(over.reason, /over the length target/);
});

// A track-only keep-out on a routing layer lets through vias cross it (Waffle.keepoutBlocks); the DRC
// (WafflePCBDraw.keepoutViolations) finds none of the suggested copper in a keep-out.
test("a track-only keep-out on an inner layer lets through vias cross it", () => {
  for (const f of ["spatial", "pcb-appearance", "pcb-draw"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const suggest = (ko, layers) => {
    // SMD ends and a Top wall across the whole board: every route changes layer twice.
    const {d, defs} = board({layer: "Top", items: [{id: "wall", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[20, -1], [20, 31]]},
      {id: "ko", kind: "graphic", width: 0, closed: true, fill: true, ...ko}]});
    if (layers) d.stackup = {version: 1, layers: globalThis.WaffleStackup.preset("4").layers, drillPairs: []};
    const r = E.suggest(d, defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", ...(layers ? {layers} : {})});
    assert.ok(r.ok, r.reason);
    for (const a of r.alternatives) {
      const plan = E.toPlan(a, {net: "SIG"}), ids = new Set(plan.add.map(i => i.id));
      assert.deepEqual(WafflePCBDraw.keepoutViolations({...d, items: [...d.items, ...plan.add]}, defs, {limit: Infinity}).filter(v => ids.has(v.id)), [], a.kind);
    }
    return r.alternatives;
  };
  const inner = suggest({layer: "Inner 1", keepout: true, points: rect(0, 0, 40, 30), keepoutRestrictions: A.keepoutBits.track}, ["Top", "Inner 1", "Bottom"]);
  assert.ok(inner[0].vias.length >= 2, "through vias cross an Inner 1 track-only keep-out");
});

test("differential pairs: a coupled single-layer ghost with both tracks legal", () => {
  const d = A.sheet("pcb", "Pair"); d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const pad = (id, x, y, net) => ({id, kind: "pad", x, y, w: 0.5, h: 0.5, shape: "rect", layer: "Top", net});
  d.items.push(pad("p1", 5, 14.6, "D_P"), pad("n1", 5, 15.4, "D_N"), pad("p2", 35, 14.6, "D_P"), pad("n2", 35, 15.4, "D_N"));
  const r = E.suggest(d, new Map(), {net: "D_P", from: [5, 14.6], to: [35, 14.6], fromLayer: "Top", pair: {partner: "D_N", from2: [5, 15.4], to2: [35, 15.4], gap: 0.3, width: 0.2}});
  assert.ok(r.ok, r.reason);
  const a = r.alternatives[0];
  assert.equal(a.kind, "pair"); assert.equal(a.legs.length, 2); assert.equal(a.legs[1].net, "D_N");
  const plan = E.toPlan(a, {net: "D_P"}), ids = new Set(plan.add.map(i => i.id)), test2 = {...d, items: [...d.items, ...plan.add]};
  assert.equal(H.clearanceViolations(test2, new Map(), ids).filter(v => !(new Set([v.a, v.b]).has("D_P") && new Set([v.a, v.b]).has("D_N"))).length, 0);
});

test("every key preset binds the suggestion keys (table presets too) with no new conflicts", () => {
  require("../../app/shell/commands-keymap/keymap-presets.js");
  const K = globalThis.WaffleKeymap, before = K.preset();
  try {
    for (const p of K.presets()) {
      K.setPreset(p.id);
      const keys = id => (K.table().byCommand.get(id) || []).map(r => r.key);
      assert.ok(keys("route-suggest-accept").includes("Tab"), p.id + ": Tab accepts");
      assert.ok(keys("route-suggest-next").includes("Shift+Tab"), p.id + ": Shift+Tab cycles");
      assert.ok(keys("route-suggest-dismiss").includes("Escape"), p.id + ": Escape dismisses");
      const mine = K.conflicts().filter(c => /route suggestion/i.test(c.message));
      assert.deepEqual(mine.map(c => c.message), [], p.id);
    }
  } finally { K.setPreset(before); }
});

test("habits learn from hand-routed plans: layers, directions, corners, vias, pad exits", () => {
  const {d} = board(), p = HB.empty();
  HB.observeInto(p, d, null, {add: [{kind: "track", layer: "Top", width: 0.2, net: "A", points: [[0, 0], [10, 0], [12, 2], [20, 2]]}, {kind: "via", x: 20, y: 2, net: "A"}]});
  assert.equal(p.routes, 1); assert.equal(p.corners["45"], 2); assert.equal(p.classes.Default.vias, 1);
  assert.ok(p.dirs.Top.h > 17 && p.dirs.Top.d > 2);
  const lines = HB.describe(p).join("\n");
  assert.match(lines, /Learned from 1 route/); assert.match(lines, /Top 100%/);
});

test("tune() resets amplitude across signs and chamfers 45° corners when !ortho", () => {
  const {d, defs} = board();
  // Block sign = +1 (y > 15) with an obstacle track so tune() must use sign = -1 at full amplitude.
  d.items.push({id: "blk", kind: "track", layer: "Top", width: 0.4, net: "OTHER", points: [[8, 15.6], [32, 15.6]]});
  const W = E.world(d, defs, {});
  const rules = R.core.rulesFor(d, {}, null, defs);
  const ctx = R.core.makeContext(W, rules, {layer: "Top", hw: 0.125, net: W.nid("SIG"), netName: "SIG"});
  const out = E.tune(ctx, W, {}, [[5, 15], [35, 15]], 4.0, 0.125, false);
  assert.ok(out && out.length > 4, "meander placed on clear negative side");
  assert.ok(E.pathLength(out) >= 30 + 3.9, "length increased into target band: " + E.pathLength(out));
  // Verify no 90° interior corners (every turn <= 50°).
  for (let i = 1; i < out.length - 1; i++) {
    const a1 = Math.atan2(out[i][1] - out[i - 1][1], out[i][0] - out[i - 1][0]);
    const a2 = Math.atan2(out[i + 1][1] - out[i][1], out[i + 1][0] - out[i][0]);
    let turn = Math.abs(a2 - a1); if (turn > Math.PI) turn = 2 * Math.PI - turn;
    assert.ok(turn < Math.PI / 3, "chamfered 45° corner instead of 90°: " + (turn * 180 / Math.PI).toFixed(1) + "°");
  }
});

test("route-suggest guards partial accept on push suggestions and validates shoved copper against full board", () => {
  const d = {kind: "pcb", outline: [[-2, -6], [14, -6], [14, 6], [-2, 6]], items: [
    {id: "p1", kind: "pad", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "A"},
    {id: "p2", kind: "pad", x: 10, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "A"},
    {id: "sh", kind: "track", layer: "Top", width: 0.25, net: "B", points: [[5, -4], [5, 4]]},
    // An obstacle on the full board that the fake shoved path collides with:
    {id: "farObs", kind: "pad", x: 5, y: 2, w: 1, h: 1, shape: "round", layer: "Top", net: "C"}
  ]};
  const defs = new Map();
  let rev = 1, lastInfo = "";
  const prevHost = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = {
    doc: () => d, defs: () => defs, revision: () => rev, project: () => null, tool: () => "route",
    activeLayer: () => "Top", view: () => ({scale: () => 10}), redrawOverlay: () => {}, connections: () => ({airwires: []}),
    info: m => { lastInfo = m; }, edit: fn => { fn(); rev++; }
  };
  try {
    const pushAlt = {kind: "shove", label: "Push aside", legs: [{layer: "Top", width: 0.25, points: [[0, 0], [5, 0], [10, 0]]}], vias: [],
      modify: [{id: "sh", points: [[5, -4], [5, 2], [5, 4]]}], length: 10, viaCount: 0, bends: 0, layers: ["Top"]};
    RS._state.query = {net: "A", from: [0, 0], to: [10, 0], fromLayer: "Top", doc: d, rev};
    RS._state.result = {ok: true, alternatives: [pushAlt], net: "A"};
    RS._state.index = 0; RS._state.key = "test-push";
    // Partial accept ("word") must be guarded on push suggestions.
    assert.equal(RS.accept("word"), true);
    assert.equal(rev, 1, "word accept did not prematurely modify board on push suggestion");
    assert.match(lastInfo, /whole/i);
    // Full accept must validate shoved copper against full board and reject collision with farObs.
    assert.equal(RS.accept("all"), true);
    assert.equal(rev, 1, "full accept rejected invalid shove colliding with farObs");
    assert.match(lastInfo, /out of date/i);
  } finally {
    RS.dismiss();
    globalThis.WaffleNavHost = prevHost;
  }
});

test("route-habits: importText rejects invalid JSON format and neck-down compares against main track width", () => {
  assert.throws(() => HB.importText("{}"), /not a Waffle routing habits file/i);
  assert.throws(() => HB.importText('{"format":"other","routes":5}'), /not a Waffle routing habits file/i);
  const defs = new Map([["fp", {id: "fp", footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.3, h: 0.3, layer: "Top"}]}}]]);
  const d = {kind: "pcb", items: [{id: "u1", kind: "part", def: "fp", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {1: "SIG"}}]};
  const p = HB.empty();
  // Main segment 0.5 mm + necked segment 0.15 mm entering 0.3 mm pad:
  HB.observeInto(p, d, defs, {add: [
    {kind: "track", layer: "Top", width: 0.15, net: "SIG", points: [[0, 0], [1, 0]]},
    {kind: "track", layer: "Top", width: 0.5, net: "SIG", points: [[1, 0], [10, 0]]}
  ]});
  assert.equal(p.classes.Default.neck.seen, 1, "small pad relative to main track width is seen");
  assert.equal(p.classes.Default.neck.necked, 1, "narrow entry segment is counted as necked down");
});

test("WaffleRouter.invalidate(board) invalidates route-suggest-engine cached world", () => {
  const {d, defs} = board();
  const W1 = E.world(d, defs, {revision: 1});
  assert.equal(E.world(d, defs, {revision: 1}), W1, "reuses shared cached world at same revision");
  assert.equal(R.world(d, defs, {revision: 1}), W1, "shares cache with WaffleRouter.world");
  // Mutate items in place (same array ref and revision) and invalidate through WaffleRouter:
  d.items.push({id: "lateObs", kind: "pad", x: 20, y: 15, w: 2, h: 2, shape: "round", layer: "Top", net: "BLK"});
  R.invalidate(d);
  const W2 = E.world(d, defs, {revision: 1});
  assert.notEqual(W2, W1, "WaffleRouter.invalidate(board) forces a fresh suggestion world");
  assert.ok(W2.ownerById.has("lateObs"), "fresh world sees the newly added obstacle");
});

test("route-suggest-engine audits stacked HDI microvia parts via viaSpanClear and rounds toPlan via coords", () => {
  const d = {kind: "pcb", outline: [[0, 0], [30, 0], [30, 20], [0, 20]],
    stackup: {layers: [{key: "Top", type: "Signal"}, {key: "Inner 1", type: "Signal"}, {key: "Inner 2", type: "Signal"}, {key: "Bottom", type: "Signal"}]},
    items: [
      // Obstacle on Bottom (outside Top..Inner 2 stack): must NOT block the stacked microvia!
      {id: "botObs", kind: "pad", x: 10, y: 5, w: 1, h: 1, shape: "round", layer: "Bottom", net: "OTHER"}
    ]};
  const stackedAlt = {
    legs: [{layer: "Top", width: 0.2, points: [[2, 5], [10, 5]]}, {layer: "Inner 2", width: 0.2, points: [[10, 5], [18, 5]]}],
    vias: [{x: 10.123456789, y: 5.987654321, diameter: 0.6, drill: 0.3, parts: [
      {fromLayer: "Top", toLayer: "Inner 1", extra: {diameter: 0.6, drill: 0.3}},
      {fromLayer: "Inner 1", toLayer: "Inner 2", extra: {diameter: 0.8, drill: 0.3}}
    ]}],
    length: 16
  };
  // Verify toPlan emits round6 coordinates and per-part diameters/drills/spans.
  const plan = E.toPlan(stackedAlt, {net: "SIG"});
  const vias = plan.add.filter(i => i.kind === "via");
  assert.equal(vias.length, 2, "stacked via expands to 2 board via items");
  assert.equal(vias[0].x, 10.123457); assert.equal(vias[0].y, 5.987654);
  assert.equal(vias[0].fromLayer, "Top"); assert.equal(vias[0].toLayer, "Inner 1"); assert.equal(vias[0].diameter, 0.6);
  assert.equal(vias[1].fromLayer, "Inner 1"); assert.equal(vias[1].toLayer, "Inner 2"); assert.equal(vias[1].diameter, 0.8);
  // With obstacle only on Bottom (outside Top..Inner 2), stacked via at (10, 5) is legal.
  const altClear = {...stackedAlt, vias: [{...stackedAlt.vias[0], x: 10, y: 5}]};
  const resOk = E.validate(d, new Map(), altClear, {net: "SIG"});
  assert.equal(resOk.ok, true, "Bottom obstacle outside Top..Inner 2 does not block stacked microvia: " + resOk.reason);
  // Add an obstacle on Inner 2 at y = 5.55 (0.55 mm from center): clears base 0.6/2 + 0.2 = 0.50 mm,
  // but collides with the Inner 1..Inner 2 part's 0.8/2 + 0.2 = 0.60 mm radius+clearance!
  d.items.push({id: "in2Obs", kind: "track", layer: "Inner 2", width: 0.02, net: "OTHER", points: [[8, 5.55], [12, 5.55]]});
  R.invalidate(d);
  const resBad = E.validate(d, new Map(), altClear, {net: "SIG"});
  assert.equal(resBad.ok, false, "stacked part with larger diameter on Inner 2 fails viaSpanClear audit");
});

test("validatePush reuses cached world + W.scene and enforces project clearance rules", () => {
  require("../../app/kernel/records/project-rules.js");
  const d = {id: "pcb-push", kind: "pcb", outline: [[-2, -6], [14, -6], [14, 6], [-2, 6]], items: [
    {id: "p1", kind: "pad", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "A"},
    {id: "p2", kind: "pad", x: 10, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "A"},
    {id: "sh", kind: "track", layer: "Top", width: 0.25, net: "B", points: [[5, -4], [5, 4]]},
    {id: "near", kind: "pad", x: 6.5, y: 3, w: 0.6, h: 0.6, shape: "round", layer: "Top", net: "C"}
  ]};
  const defs = new Map();
  // Project clearance rule of 0.8 mm: shoved track at x=5.5 clears `near` (x=6.5, r=0.3, hw=0.125 -> edge gap 0.575 mm)
  // under default 0.2 mm rules, but MUST be rejected under project's 0.8 mm clearance rule!
  const project = {name: "PRJ", documents: [d], library: []};
  globalThis.WaffleProjectRules.edit(project, b => {
    const r = b.list.find(x => x.type === "clearance");
    if (r) r.gap = 0.8;
  });
  let rev = 1, lastInfo = "";
  const prevHost = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = {
    doc: () => d, defs: () => defs, revision: () => rev, project: () => project, tool: () => "route",
    activeLayer: () => "Top", view: () => ({scale: () => 10}), redrawOverlay: () => {}, connections: () => ({airwires: []}),
    info: m => { lastInfo = m; }, edit: fn => { fn(); rev++; }
  };
  try {
    // Pre-warm the cached world and ensure validatePush reuses it without rebuilding and resets W.scene.
    const rules = R.core.rulesFor(d, {}, project, defs);
    const W0 = R.world(d, defs, {revision: rev, project, rules});
    const origBuild = R.core.buildWorld;
    let builds = 0;
    R.core.buildWorld = (...a) => { builds++; return origBuild(...a); };
    try {
      const pushAlt = {kind: "shove", label: "Push aside",
        legs: [{layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]}], vias: [],
        modify: [{id: "sh", points: [[5, -4], [5.5, 3], [5, 4]]}], length: 10, viaCount: 0, bends: 0, layers: ["Top"]};
      RS._state.query = {net: "A", from: [0, 0], to: [10, 0], fromLayer: "Top", doc: d, rev};
      RS._state.result = {ok: true, alternatives: [pushAlt], net: "A"};
      RS._state.index = 0; RS._state.key = "test-push-prj";
      assert.equal(RS.accept("all"), true);
      assert.equal(rev, 1, "rejected shoved track violating 0.8 mm project clearance rule");
      assert.match(lastInfo, /out of date/i);
      assert.equal(builds, 0, "validatePush reused cached R.world without calling buildWorld");
      assert.equal(W0.scene.dirty, false, "W.scene was cleanly reset after validatePush");
    } finally {
      R.core.buildWorld = origBuild;
    }
  } finally {
    RS.dismiss();
    globalThis.WaffleNavHost = prevHost;
  }
});

test("staggered HDI route suggestions emit staggered microvias + Inner 1 bridge tracks and pass DRC", () => {
  require(require("../support/app-source-paths.cjs").appFile("hdi.js"));
  const p = A.project("SuggestHDI", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
  d.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const stack = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of stack.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  d.stackup = {version: 1, layers: stack.layers, drillPairs: []};
  WaffleHDI.apply(d, new Map(), {config: {top: 2, bottom: 2, stacking: "staggered", microvia: {diameter: .25, drill: .1, ipc4761: "VII"}}}, p);
  d.items.push(
    {id: "pa", kind: "pad", x: 5, y: 10, w: .5, h: .5, shape: "round", layer: "Top", net: "HSIG"},
    {id: "pb", kind: "pad", x: 20, y: 10, w: .5, h: .5, shape: "round", layer: "Inner 2", net: "HSIG"},
    {id: "wall", kind: "track", points: [[12, 1], [12, 19]], width: .3, layer: "Top", net: "GND"}
  );
  const r = E.suggest(d, new Map(), {net: "HSIG", from: [5, 10], to: [20, 10], fromLayer: "Top", toLayer: "Inner 2", layers: ["Top", "Inner 2"]}, {project: p});
  assert.ok(r.ok && r.alternatives.length, r.reason);
  const alt = r.alternatives[0];
  assert.ok(alt.viaCount >= 2, "staggered microvia chain expands viaCount");
  assert.ok(alt.vias[0].parts && alt.vias[0].parts.length === 2, "via carries resolved staggered parts");
  assert.ok(alt.legs.some(l => l.layer === "Inner 1" && l.bridge), "includes Inner 1 bridge track");
  assert.equal(E.validate(d, new Map(), {...alt, net: "HSIG"}, {net: "HSIG", project: p}).ok, true);

  // Partial accept at the via step preserves the Inner 1 bridge track in head and keeps rest on Inner 2.
  const viaStep = E.steps(alt).findIndex(s => s.via);
  assert.ok(viaStep >= 0);
  const {head, rest} = E.prefix(alt, viaStep);
  assert.ok(head.legs.some(l => l.layer === "Inner 1" && l.bridge), "partial accept includes bridge track");
  assert.ok(rest.legs.every(l => l.layer === "Inner 2"));

  const plan = E.toPlan(alt, {net: "HSIG"});
  const vias = plan.add.filter(i => i.kind === "via");
  const bridge = plan.add.find(i => i.kind === "track" && i.layer === "Inner 1");
  assert.equal(vias.length, 2);
  assert.ok(Math.hypot(vias[1].x - vias[0].x, vias[1].y - vias[0].y) >= 0.354 - 1e-6);
  assert.ok(bridge && Math.hypot(bridge.points[0][0] - vias[0].x, bridge.points[0][1] - vias[0].y) < 1e-6);
  assert.ok(Math.hypot(bridge.points[1][0] - vias[1].x, bridge.points[1][1] - vias[1].y) < 1e-6);

  const after = {...d, items: [...d.items, ...plan.add]};
  const drc = WaffleRules.drc(after, new Map(), WaffleRules.effective(after, p), {project: p, types: ["layerPairs", "hdiVias", "holeToHole", "clearance", "viaStyle", "annularRing"]});
  assert.deepEqual(drc.violations, [], JSON.stringify(drc.violations));
  const conn = WaffleConnectivity.inspect(after, new Map());
  assert.equal(conn.airwires.length, 0); assert.equal(conn.shorts.length, 0);

  // Length-target tuning when staggered Inner 1 bridge leg is the longest leg (and Inner 1 is not in layers) does not crash.
  {
    const set = Waffle.clone(WaffleRules.effective(d, p));
    const hv = set.list.find(r => r.type === "hdiVias");
    if (hv) hv.minStagger = 0.8;
    WaffleRules.store(d, p, set);
    const dShort = {...d, items: [
      {id: "pa", kind: "pad", x: 5, y: 10, w: .5, h: .5, shape: "round", layer: "Top", net: "HSIG"},
      {id: "pb", kind: "pad", x: 5.9, y: 10, w: .5, h: .5, shape: "round", layer: "Inner 2", net: "HSIG"}
    ]};
    const rLen = E.suggest(dShort, new Map(), {net: "HSIG", from: [5, 10], to: [5.9, 10], fromLayer: "Top", toLayer: "Inner 2", fromFree: true, layers: ["Top", "Inner 2"], length: {min: 2, max: 3, offset: 0, final: true}}, {project: p});
    assert.ok(rLen && typeof rLen.ok === "boolean", "length-target tuning skips bridge legs without throwing");
  }
});

test("pair suggestions reject via transitions that violate partner-net via rules", () => {
  const d = A.sheet("pcb", "PairViaRule"); d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const pad = (id, x, y, net, layer) => ({id, kind: "pad", x, y, w: 0.5, h: 0.5, shape: "rect", layer, net});
  d.items.push(
    pad("p1", 5, 14.6, "D_P", "Top"), pad("n1", 5, 15.4, "D_N", "Top"),
    pad("p2", 35, 14.6, "D_P", "Bottom"), pad("n2", 35, 15.4, "D_N", "Bottom")
  );
  // Make default via illegal for partner D_N (requiring hole >= 2 mm, larger than default 0.6 mm diameter).
  const rs = WaffleRules.create();
  rs.list.unshift({id: "dn-via", name: "DN Via", type: "viaStyle", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.create('via in net "D_N"'), holeMin: 2.0, holePreferred: 2.0, holeMax: 2.5, diameterMin: 2.6, diameterPreferred: 2.6, diameterMax: 3.0});
  d.rules = WaffleRules.normalize(rs);
  const r = E.suggest(d, new Map(), {net: "D_P", from: [5, 14.6], to: [35, 14.6], fromLayer: "Top", toLayer: "Bottom", pair: {partner: "D_N", from2: [5, 15.4], to2: [35, 15.4], gap: 0.3, width: 0.2}});
  assert.equal(r.ok, false, "should refuse when partner net via fails viaFitsSpan");
});

test("lazy single-layer rasterization and direct-connector fast path cut stampCells while preserving legality and habits", () => {
  // 1. Unobstructed connection hits direct-connector fast path with 0 stampCells calls.
  const clear = board();
  const rDirect = E.suggest(clear.d, clear.defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false, shove: false});
  assert.ok(rDirect.ok, rDirect.reason);
  assert.equal(rDirect.stats.fastDirect, true, "unobstructed connection uses direct-connector fast path");
  assert.equal(rDirect.stats.stampCalls, 0, "direct fast path performs 0 stampCells calls");
  assert.ok(legal(clear.d, clear.defs, rDirect.alternatives[0], "SIG"));
  assert.deepEqual(rDirect.alternatives[0].layers, ["Top"]);

  // 2. Direct fast path respects habit layer bias and exitAxis preference.
  const botBias = {layers: {Top: 0, Bottom: 1}, dirs: {Bottom: "h", Top: "v"}};
  const rBot = E.suggest(clear.d, clear.defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false, shove: false, bias: botBias});
  assert.ok(rBot.ok);
  assert.deepEqual(rBot.alternatives[0].layers, ["Bottom"], "direct fast path picks habit-preferred Bottom");
  assert.equal(rBot.stats.stampCalls, 0);
  // Cross-axis exitAxis penalty prevents direct fast path from skipping a cheaper exit search.
  const rExit = E.suggest(clear.d, clear.defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: false, shove: false, bias: {exitAxis: [0, 1]}});
  assert.ok(rExit.ok && legal(clear.d, clear.defs, rExit.alternatives[0], "SIG"));
  assert.equal(rExit.stats.fastDirect, false, "direct fast path defers to grid search when exitAxis penalizes direct line");

  // 3. SMD connection with a small obstacle (detour < 2*viaCost) stamps only 1 layer before onFirst.
  const smd = board({layer: "Top", items: [{id: "blk", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[20, 14], [20, 16]]}]});
  let firstStats = null;
  const rSmd = E.suggest(smd.d, smd.defs, {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", alternatives: true, shove: false}, {
    onFirst: r => { firstStats = r.stats; }
  });
  assert.ok(rSmd.ok && firstStats, "first ghost emitted via onFirst");
  assert.equal(firstStats.fastDirect, false, "blocked direct connector uses grid search");
  assert.equal(firstStats.stampCalls, 1, "first ghost stamps only the single routed layer (1 call vs 4 eager)");
  assert.ok(legal(smd.d, smd.defs, rSmd.alternatives[0], "SIG"));
  assert.equal(rSmd.alternatives[0].viaCount, 0);
  // Full multi-layer alternatives still complete after onFirst.
  assert.ok(rSmd.alternatives.length >= 1 && rSmd.alternatives.every(a => legal(smd.d, smd.defs, a, "SIG")));
});

test("worker pre-warms on Route tool idle and canvas hover while respecting Efficiency, cancel, and suggestOn=start", async () => {
  const {d, defs} = board();
  let curTool = "select", efficient = false;
  const listeners = new Map(), workers = [], idleQueue = [];
  let idleSeq = 0;
  const emit = (ev, detail) => (listeners.get(ev) || []).forEach(fn => fn(detail));
  const h = {
    canvas: () => CANVAS, setTool(t) { curTool = t; emit("tool", t); }, doc: () => d, defs: () => defs,
    project: () => ({name: "WarmTest", documents: [d], library: []}), tool: () => curTool, revision: () => 1,
    view: () => ({scale: () => 20}), connections: () => ({airwires: wiresOf(d)()}), readConnections: async () => ({airwires: wiresOf(d)()}),
    activeLayer: () => "Top", units: () => "mm", edit(fn) { fn(); }, info() {}, redrawOverlay() {},
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); }
  };
  const priorWorker = globalThis.Worker, priorIdle = globalThis.WaffleIdle, priorPower = globalThis.WafflePower, priorPref = globalThis.WafflePref;
  globalThis.WaffleNavHost = h;
  globalThis.WafflePower = {visible: () => true, efficient: () => efficient, onChange: () => () => {}};
  globalThis.WaffleIdle = {
    idle(fn) { const id = ++idleSeq; idleQueue.push({id, fn, cancelled: false}); return id; },
    cancel(id) { const e = idleQueue.find(x => x.id === id); if (e) e.cancelled = true; },
    afterFrame: fn => setTimeout(fn, 0)
  };
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(m) { if (m.type === "ping") this.pinged = true; }
    terminate() { this.stopped = true; }
  };
  try {
    RS.stopWorker();
    RS._state.installed = false;
    RS.install();
    assert.equal(workers.length, 0, "install does not start a worker");
    // Switching to route then leaving before idle cancels warm-up.
    h.setTool("route");
    assert.equal(idleQueue.length, 1, "switching to Route schedules an idle warm-up");
    h.setTool("select");
    assert.equal(idleQueue[0].cancelled, true, "leaving Route cancels pending warm-up");
    for (const e of idleQueue) if (!e.cancelled) e.fn();
    assert.equal(workers.length, 0, "cancelled warm-up starts no worker");

    // Efficiency suppresses idle warm-up and hover warm-up.
    efficient = true;
    h.setTool("route");
    RS.probe([1, 1]);
    for (const e of idleQueue) if (!e.cancelled) e.fn();
    assert.equal(workers.length, 0, "Efficiency starts no warm-up worker");

    // Normal power + Route tool warms on idle before any airwire hover.
    efficient = false;
    h.setTool("select");
    h.setTool("route");
    const lastIdle = idleQueue.at(-1);
    assert.ok(lastIdle && !lastIdle.cancelled);
    lastIdle.fn();
    assert.equal(workers.length, 1, "Route tool idle pre-warms the worker");
    assert.equal(workers[0].pinged, true);

    // Stop worker: bare canvas hover with suggestOn="start" does not warm; hover mode does warm before hitting a wire.
    RS.stopWorker();
    globalThis.WafflePref = {get: k => k === "routing.suggestOn" ? "start" : undefined};
    RS.probe([1, 1]); // far from airwire at y=15
    assert.equal(workers.length, 1, "suggestOn=start does not speculatively warm on hover");
    delete globalThis.WafflePref;
    RS.probe([1, 1]); // far from airwire at y=15
    assert.equal(workers.length, 2, "canvas pointer move with Route tool warms worker before reaching airwire");

    // Cold-start lazy load: install() called when host.tool() is ALREADY "route" schedules idle warm-up after settle,
    // and respects routing.suggest=false and Efficiency mode.
    RS.stopWorker();
    idleQueue.length = 0;
    curTool = "route";
    globalThis.WafflePref = {get: k => k === "routing.suggest" ? false : undefined};
    RS._state.installed = false; RS.install();
    await sleep(75);
    assert.equal(idleQueue.length, 0, "disabled routing.suggest does not warm on cold-start install");
    delete globalThis.WafflePref;

    efficient = true;
    RS._state.installed = false; RS.install();
    await sleep(75);
    assert.equal(idleQueue.length, 0, "Efficiency mode does not warm on cold-start install");

    efficient = false;
    RS._state.installed = false; RS.install();
    assert.equal(workers.length, 2, "cold-start install does not synchronously start a worker");
    await until(() => idleQueue.length === 1);
    assert.equal(idleQueue[0].cancelled, false, "cold-start install when already in Route tool queues WaffleIdle warm-up");
    idleQueue[0].fn();
    assert.equal(workers.length, 3, "idle callback warms worker for cold-start Route tool activation");
    assert.equal(workers[2].pinged, true);

    // If build() throws after startWorker() creates a fresh worker in send(), idleStop is still armed.
    RS.stopWorker();
    const origDefs = h.defs;
    let defsThrows = false;
    h.defs = () => { if (defsThrows) throw new Error("boom"); return origDefs(); };
    const prevWarn = console.warn;
    console.warn = () => {};
    try {
      RS._state.key = "";
      RS.probe([12, 15]);
      RS.stopWorker(); // drop warmed worker so send() itself calls startWorker()
      const beforeW = workers.length;
      defsThrows = true;
      await sleep(30);
      assert.equal(workers.length, beforeW + 1, "send() created a fresh worker before build() threw");
      assert.ok(RS._state.worker && RS._state.idleStop, "freshly started worker keeps idleStop armed even when build() throws");
    } finally {
      console.warn = prevWarn;
      h.defs = origDefs;
    }
  } finally {
    RS.probe(null); RS.stopWorker(); RS._state.installed = false;
    delete globalThis.WaffleNavHost;
    if (priorPower) globalThis.WafflePower = priorPower; else delete globalThis.WafflePower;
    if (priorIdle) globalThis.WaffleIdle = priorIdle; else delete globalThis.WaffleIdle;
    if (priorWorker) globalThis.Worker = priorWorker; else delete globalThis.Worker;
    if (priorPref) globalThis.WafflePref = priorPref; else delete globalThis.WafflePref;
  }
});

test("diffPairMap cache invalidates on rule edit, undo, and document switch matching uncached lookup", () => {
  const mkPairBoard = (name, withPair) => {
    const d = A.sheet("pcb", name); d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    d.items.push(
      {id: "p1", kind: "pad", x: 5, y: 14.6, w: 0.5, h: 0.5, shape: "rect", layer: "Top", net: "D_P"},
      {id: "n1", kind: "pad", x: 5, y: 15.4, w: 0.5, h: 0.5, shape: "rect", layer: "Top", net: "D_N"},
      {id: "p2", kind: "pad", x: 35, y: 14.6, w: 0.5, h: 0.5, shape: "rect", layer: "Top", net: "D_P"},
      {id: "n2", kind: "pad", x: 35, y: 15.4, w: 0.5, h: 0.5, shape: "rect", layer: "Top", net: "D_N"}
    );
    if (withPair) {
      const rs = WaffleRules.create();
      rs.diffPairs = [{name: "DP0", positive: "D_P", negative: "D_N"}];
      d.rules = rs;
    }
    return d;
  };
  let doc = mkPairBoard("PairA", false), rev = 0;
  let project = {name: "PairPrj", documents: [doc], library: []};
  const defs = new Map(), listeners = new Map();
  const emit = ev => (listeners.get(ev) || []).forEach(fn => fn());
  const wires = () => [
    {net: "D_P", from: [5, 14.6], to: [35, 14.6]},
    {net: "D_N", from: [5, 15.4], to: [35, 15.4]}
  ];
  const h = {
    canvas: () => CANVAS, setTool() {}, doc: () => doc, defs: () => defs,
    project: () => project, tool: () => "route", revision: () => rev,
    view: () => ({scale: () => 20}), connections: () => ({airwires: wires()}), readConnections: async () => ({airwires: wires()}),
    activeLayer: () => "Top", units: () => "mm", edit(fn) { fn(); rev++; emit("change"); }, info() {}, redrawOverlay() {},
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); }
  };
  const prevHost = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = h;
  try {
    RS._state.installed = false; RS._state.aw = null; RS._state.pairIndex = null;
    RS.install();
    const q = {net: "D_P", from: [5, 14.6], to: [35, 14.6], fromLayer: "Top"};
    assert.equal(RS._build(q).query.pair, null, "no diff pair before rule added");
    // Add diff pair rule via edit (bumps revision).
    h.edit(() => {
      const rs = WaffleRules.create();
      rs.diffPairs = [{name: "DP0", positive: "D_P", negative: "D_N"}];
      WaffleRules.store(doc, project, rs);
    });
    const afterAdd = RS._build(q).query.pair;
    assert.ok(afterAdd && afterAdd.partner === "D_N", "cache refreshes after rule edit");
    assert.equal(WaffleRules.diffPairs(doc, {project}).length, 1, "matches uncached WaffleRules.diffPairs");
    // Undo rule removal (reverts rules, bumps revision).
    h.edit(() => { const rs = WaffleRules.create(); rs.diffPairs = []; WaffleRules.store(doc, project, rs); });
    assert.equal(RS._build(q).query.pair, null, "cache invalidates on undo");
    assert.equal(WaffleRules.diffPairs(doc, {project}).length, 0, "undo matches uncached WaffleRules.diffPairs");
    // Document switch to another board with a diff pair invalidates cache even at same revision.
    doc = mkPairBoard("PairB", false);
    project = {name: "PairPrj2", documents: [doc], library: []};
    { const rs = WaffleRules.create(); rs.diffPairs = [{name: "DP0", positive: "D_P", negative: "D_N"}]; WaffleRules.store(doc, project, rs); }
    emit("document");
    const afterSwitch = RS._build(q).query.pair;
    assert.ok(afterSwitch && afterSwitch.partner === "D_N", "cache invalidates on document switch");
    assert.equal(WaffleRules.diffPairs(doc, {project}).length, 1, "document switch matches uncached WaffleRules.diffPairs");
    // Stubbed WaffleRules with diffPairs but without stored still resolves diff pairs cleanly.
    const origRules = globalThis.WaffleRules;
    RS._state.pairIndex = null;
    globalThis.WaffleRules = {diffPairs: () => [{name: "DP_STUB", positive: "D_P", negative: "D_N"}]};
    try {
      const stubPair = RS._build(q).query.pair;
      assert.ok(stubPair && stubPair.partner === "D_N", "diffPairMap works when WaffleRules.stored is absent");
    } finally {
      globalThis.WaffleRules = origRules;
    }
  } finally {
    RS.probe(null); RS.stopWorker(); RS._state.installed = false; RS._state.pairIndex = null; RS._state.aw = null;
    if (prevHost) globalThis.WaffleNavHost = prevHost; else delete globalThis.WaffleNavHost;
  }
});

test("worker MessageChannel trigger drains back-to-back messages latest-wins and skips board rebuild on same revision", async () => {
  const vm = require("node:vm"), dir = path.join(__dirname, "../../app/packages/pcb-routing");
  class FakeChannel {
    constructor() {
      this.port1 = {onmessage: null};
      this.port2 = {postMessage: () => setTimeout(() => this.port1.onmessage?.({data: 0}), 0)};
    }
  }
  const scope = vm.createContext({TextDecoder, TextEncoder, console, setTimeout, clearTimeout, MessageChannel: FakeChannel});
  scope.self = scope;
  scope.importScripts = (...names) => { for (const name of names) { const filename = path.resolve(dir, name); vm.runInContext(fs.readFileSync(filename, "utf8"), scope, {filename}); } };
  scope.importScripts("route-suggest-worker.js");
  const replies = [];
  scope.postMessage = reply => replies.push(structuredClone(reply));
  scope.onmessage({data: {type: "ping"}});
  assert.ok(replies.some(r => r.type === "ready"), "worker answers ping ready");

  const {d, defs} = board({wall: true});
  const {items, ...boardMeta} = d;
  const q1 = {net: "SIG", from: [5, 15], to: [35, 15], fromLayer: "Top", budgetMs: 60, alternatives: false, shove: false};
  scope.onmessage({data: {type: "suggest", id: 1, board: boardMeta, items, defs: [], defIds: [], query: q1, options: {}}});
  scope.onmessage({data: {type: "suggest", id: 2, board: null, items, defs: [], defIds: [], query: q1, options: {}}});
  await until(() => replies.some(r => r.id === 2 && !r.partial));
  assert.deepEqual(replies.find(r => r.id === 1), {type: "result", id: 1, stale: true}, "older queued query dropped stale");
  assert.equal(replies.find(r => r.id === 2 && !r.partial)?.result?.ok, true, "newest query completes legally");

  // Same-revision second hover skips rebuilding boardPayload (WaffleCopper.regions not called again).
  const origCopper = globalThis.WaffleCopper;
  let regionCalls = 0;
  d.pcbDrawing = {pours: []};
  globalThis.WaffleCopper = {...origCopper, regions: (...a) => { regionCalls++; return origCopper.regions(...a); }};
  const priorWorker = globalThis.Worker, priorPower = globalThis.WafflePower;
  const h = fakeHost(d, defs, wiresOf(d));
  const prj = h.project();
  h.project = () => prj;
  const posts = [];
  globalThis.WaffleNavHost = h;
  globalThis.WafflePower = {visible: () => true, efficient: () => false, onChange: () => () => {}};
  globalThis.Worker = class {
    postMessage(m) {
      if (m.type === "ping") this.onmessage?.({data: {type: "ready"}});
      else { posts.push(m); this.onmessage?.({data: {type: "result", id: m.id, result: {ok: true, alternatives: [{kind: "best", legs: [{layer: "Top", width: 0.25, points: [[5, 15], [35, 15]]}], vias: [], length: 30, viaCount: 0}]}}}); }
    }
    terminate() {}
  };
  try {
    HB.reset(prj);
    RS.stopWorker(); RS._state.installed = false; RS.install();
    RS.probe([12, 15]); await until(() => posts.length === 1);
    assert.equal(regionCalls, 1, "first hover builds boardPayload once");
    assert.ok(posts[0].board !== null, "first hover sends board");
    RS.probe(null); RS.probe([12, 15]); await until(() => posts.length === 2);
    assert.equal(regionCalls, 1, "same-revision second hover skips boardPayload rebuild");
    assert.equal(posts[1].board, null);
  } finally {
    globalThis.WaffleCopper = origCopper;
    RS.probe(null); RS.stopWorker(); RS._state.installed = false;
    delete globalThis.WaffleNavHost;
    if (priorPower) globalThis.WafflePower = priorPower; else delete globalThis.WafflePower;
    if (priorWorker) globalThis.Worker = priorWorker; else delete globalThis.Worker;
  }
});
require("../support/async-suite.cjs")(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log("ok   " + name); }
    catch (e) { console.log("FAIL " + name); throw e; }
  }
});
