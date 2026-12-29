"use strict";
// Tests for:
//   1. Pre-commit online DRC during live drag preview (WaffleDRCOnline.preview, WaffleDRCView,
//      WaffleDRCMarkers, WaffleAdaptiveSensors.onDragPause + throttled fallback).
//   2. Incremental & on-demand per-net net-wide DRC (WaffleDRC.checkNets, WaffleRules.drc netFilter,
//      WaffleDRCOnline S.nets incremental updates, WaffleDRCWorker "nets"/"online", WaffleDRCView.checkNet
//      and "drc-net" publication).
// Run: node tests/checks/precommit-netwide-drc.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of [
  "i18n", "model", "parts", "nav-common", "spatial", "board-shape", "pcb-appearance", "pcb-pours",
  "pcb-draw", "altium-rules", "component-classes", "design-query-record", "rules", "signals",
  "viastack", "stackup-materials", "stackup", "impedance", "polygon-pour", "net-ties",
  "connectivity", "connectivity-live", "length-tuning", "timing-vision", "xsignals",
  "more-rules", "drc-fixes", "drc-pours", "drc", "undo-store", "edit-summary", "waivers",
  "drc-waivers", "checks", "drc-live", "pcb-edit", "problem-marks", "drc-online", "drc-markers",
  "drc-view", "drc-worker", "adaptive", "adaptive-sensors", "finding-table"
]) require(appFile(m + ".js"));
require("../support/drc-geometry.cjs");
const page = require("../support/follow.cjs").page({runs: true});
require("../../app/kernel/runtime/project-session.js");

const A = globalThis.Waffle, R = globalThis.WaffleRules, D = globalThis.WaffleDRC;
const O = globalThis.WaffleDRCOnline, V = globalThis.WaffleDRCView, K = globalThis.WaffleChecks;
const M = globalThis.WaffleDRCMarkers, U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, W = globalThis.WaffleDRCWorker;
const Q = globalThis.WaffleDesignQueryRecord.selector, F = globalThis.WaffleFollow;

let passed = 0;
const asyncTests = [];
function test(name, fn) {
  if (fn.constructor.name === "AsyncFunction") { asyncTests.push({name, fn}); return; }
  fn(); passed++; console.log("ok - " + name);
}

const track = (id, net, points, width = 0.25, layer = "Top") => ({id, kind: "track", net, layer, width, points});
const via = (id, net, x, y, diameter = 0.6, drill = 0.3) => ({id, kind: "via", net, layer: "Multi", x, y, diameter, drill});
const part = (id, def, ref, x, y, pinNets = {}, extra = null) => ({id, kind: "part", def, ref, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const makeRule = (id, type, name, props) => ({id, type, name, enabled: true, priority: 1, ...props});
const makePadDef = (id = "d_smd", w = 1.2, h = 0.8) => ({
  id, name: id,
  symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []},
  footprint: {
    name: id,
    pads: [{number: "1", x: 0, y: 0, w, h, shape: "rect", layer: "Top", drill: 0}],
    shapes: [{kind: "path", layer: "TopOverlay", points: [[-0.9, -0.7], [0.9, -0.7], [0.9, 0.7], [-0.9, 0.7], [-0.9, -0.7]], width: 0.12}]
  }
});
const makeTwoPadDef = (id = "d_two") => ({
  id, name: id,
  symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 10, y: 0}], shapes: []},
  footprint: {
    name: id,
    pads: [
      {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0},
      {number: "2", x: 10, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0}
    ],
    shapes: []
  }
});

function makeBoardProject(name, lib, docSpec, rules) {
  const project = A.project(name);
  project.library = lib;
  const board = A.sheet("pcb", docSpec.name || name);
  Object.assign(board, docSpec);
  project.documents = [board];
  A.validate(project);
  if (rules) R.store(project.documents[0], project, rules);
  return {project, doc: project.documents[0], defs: new Map(project.library.map(d => [d.id, d])), rules: R.stored(project.documents[0], project) || rules};
}

function makeHost({project, doc, defs, selection = new Set(), highlight = "", view = null}) {
  const listeners = new Map(), frameListeners = new Map(), actions = new Map(), renderers = new Set();
  const state = {drag: null, dragPreview: null, selection, highlight, revisions: 1, infos: [], invalidated: 0};
  const emit = (t, detail) => {
    for (const f of listeners.get(t) || []) f(detail);
    for (const f of frameListeners.get(t) || []) f(detail);
  };
  return {
    project: () => project, doc: () => doc, docById: id => project.documents.find(d => d.id === id) || null,
    panes: () => [{docId: doc.id, active: true, canvas: null, state: {}, ...(view ? {view} : null)}],
    defs: () => defs, units: () => "mm", revision: () => state.revisions,
    selection: () => state.selection, highlight: () => state.highlight,
    drag: () => state.drag, dragPreview: () => state.dragPreview, tool: () => "select",
    ...(view ? {view: () => view} : null),
    info: msg => state.infos.push(msg),
    invalidate: () => { state.invalidated++; }, invalidateDocument: () => { state.invalidated++; },
    on: (t, f, o) => {
      const m = o?.frame ? frameListeners : listeners;
      if (!m.has(t)) m.set(t, new Set());
      m.get(t).add(f);
      return () => m.get(t).delete(f);
    },
    registerAction: (id, f) => actions.set(id, f), act: (id, arg) => actions.get(id)?.(arg),
    addRenderer: f => { renderers.add(f); return () => renderers.delete(f); },
    hasBoardArtwork: () => true, emit, state, actions, renderers
  };
}

const sortSig = list => list.map(v => [
  v.type, v.ruleName, v.title, v.what || "", v.limit || "",
  v.required != null ? +Number(v.required).toFixed(4) : "",
  v.delay?.required != null ? +Number(v.delay.required).toFixed(2) : ""
].join("|")).sort();
const boxIndex = (doc, defs) => new Map(doc.items.map(i => [i.id, globalThis.WaffleNavCommon.itemBox(doc, defs, i)]));
const withClean = fn => {
  U.reset(); K.clear();
  try {
    const r = fn();
    if (r?.then) return r.finally(() => { U.reset(); K.clear(); });
    U.reset(); K.clear();
    return r;
  } catch (e) { U.reset(); K.clear(); throw e; }
};
const checkNow = doc => V.check({timeRemaining: () => 50}, doc, true);
const startOnline = (host, doc, run = true) => { globalThis.WaffleFollowHost.attach(host); V.attach(host); V.setEnabled(true); if (run) return checkNow(doc); };
const rec = (project, doc, items) => J.record(project, {doc, items: Array.isArray(items) ? items : [items]});
const beginDrag = (host, drag) => { host.state.drag = drag; host.emit("move-intent", drag); };

function withFakeAdaptive(fn, {enabled = true} = {}) {
  const origSens = globalThis.WaffleAdaptiveSensors, origAdap = globalThis.WaffleAdaptive;
  const pauseCallbacks = [];
  globalThis.WaffleAdaptive = {enabled: () => enabled, latency: () => ({p95: 8})};
  globalThis.WaffleAdaptiveSensors = {onDragPause(cb) { pauseCallbacks.push(cb); return () => {}; }};
  const restore = () => { globalThis.WaffleAdaptiveSensors = origSens; globalThis.WaffleAdaptive = origAdap; };
  try {
    const out = fn({pauseCallbacks, fire: evt => { for (const cb of pauseCallbacks) cb(evt); }});
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (e) { restore(); throw e; }
}

function withFakeTimers(fn) {
  const real = {setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout};
  const fakeTimers = new Map();
  let nextId = 1;
  globalThis.setTimeout = (cb, ms) => { const id = nextId++; fakeTimers.set(id, {fn: cb, ms}); return id; };
  globalThis.clearTimeout = id => fakeTimers.delete(id);
  try { return fn({fakeTimers}); }
  finally { globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document, listeners = new Map();
  globalThis.document = {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener(type, f) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(f); },
    removeEventListener(type, f) { listeners.get(type)?.delete(f); }
  };
  try { return fn(); } finally { globalThis.document = prevDoc; }
}

async function withHostedMock(clientFn, fn) {
  const origWindow = globalThis.window, origClient = globalThis.WaffleLivePourClient;
  globalThis.window = {document: {}};
  globalThis.WaffleLivePourClient = {check: clientFn};
  try { return await fn(); }
  finally { globalThis.window = origWindow; globalThis.WaffleLivePourClient = origClient; }
}

// ------------------------------------------------------------------ Part 1: Pre-commit Online DRC during drag preview

test("pre-commit drag preview detects violations before commit, refreshes on move, restores on cancel, hands off on commit", () => withClean(() => {
  const def = makePadDef("def_u", 1.0, 1.0);
  const {project, doc, defs} = makeBoardProject("Drag", [def], {
    id: "pcb_drag", name: "DragTest", thickness: 1.6, layers: 2, grid: 1,
    outline: [[-5, -5], [60, -5], [60, 50], [-5, 50]],
    items: [
      track("far1", "FAR1", [[40, 40], [50, 40]]),
      track("far2", "FAR2", [[40, 40.3], [50, 40.3]]), // spacing 0.05 < 0.2mm clearance
      track("t1", "NET_A", [[0, 0], [10, 0]]),
      track("t2", "NET_B", [[0, 5], [10, 5]])
    ]
  }, R.create({clearance: 0.2}));

  J.touch(project); J.sync(project);
  const host = makeHost({project, doc, defs, selection: new Set(["t1"])});
  const initRes = startOnline(host, doc);
  assert.ok(initRes.violations.some(v => v.id === "far1" || v.otherId === "far1"), "far violation detected initially");
  assert.ok(!initRes.violations.some(v => v.id === "t1" || v.otherId === "t1"), "no initial violation near t1");
  const committedHistoryLen = J.documentVersions(doc, project, true).seq;
  const committedChecksBeforeDrag = K.violations({doc: doc.id, source: "drc"}).map(v => v.key + ":" + v.check).sort();

  const t1 = doc.items.find(i => i.id === "t1"), drag = {kind: "move", translation: {affected: [t1]}};
  beginDrag(host, drag);
  t1.points = [[0, 5.1], [10, 5.1]]; host.emit("move-preview", drag);
  const pv1 = V.previewDrag({doc});
  assert.ok(pv1 && pv1.mode === "preview", "preview ran");
  const liveHits1 = pv1.violations.filter(v => v.id === "t1" || v.otherId === "t1");
  assert.ok(liveHits1.some(v => v.type === "clearance"), "pre-commit preview flags clearance at transient position");
  assert.ok(liveHits1.some(v => v.type === "short"), "pre-commit preview flags short at transient position");
  assert.ok(pv1.violations.some(v => v.id === "far1" || v.otherId === "far1"), "unaffected far violation stays visible");
  assert.ok(V.violations(doc.id).some(v => v.id === "t1" || v.otherId === "t1"), "view exposes transient markers pre-commit");
  assert.equal(J.documentVersions(doc, project, true).seq, committedHistoryLen, "no undo journal step recorded during preview");
  assert.deepEqual(K.violations({doc: doc.id, source: "drc"}).map(v => v.key + ":" + v.check).sort(), committedChecksBeforeDrag, "WaffleChecks committed store untouched pre-commit");

  t1.points = [[0, 2.0], [10, 2.0]]; host.emit("move-preview", drag);
  assert.ok(!V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "moving further clears previous transient markers");
  const pv2 = V.previewDrag({doc});
  assert.ok(!pv2.violations.some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "valid transient position produces 0 clearance/short violations on dragged track");
  assert.ok(pv2.violations.some(v => v.id === "far1" || v.otherId === "far1"), "unaffected violation still preserved");

  t1.points = [[0, 5.05], [10, 5.05]]; host.emit("move-preview", drag); V.previewDrag({doc});
  assert.ok(V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && v.type === "clearance"), "violation back at collision spot");
  t1.points = [[0, 0], [10, 0]]; host.state.drag = null; host.emit("move-end");
  assert.ok(!V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "Esc cancel immediately clears transient markers");
  assert.ok(V.violations(doc.id).some(v => v.id === "far1" || v.otherId === "far1"), "Esc cancel keeps exact committed violations");
  assert.equal(J.documentVersions(doc, project, true).seq, committedHistoryLen, "Esc cancel recorded 0 undo entries");

  beginDrag(host, drag);
  t1.points = [[0, 5.1], [10, 5.1]]; host.emit("move-preview", drag); V.previewDrag({doc});
  const preCommitShown = V.violations(doc.id);
  assert.ok(preCommitShown.some(v => v.id === "t1" || v.otherId === "t1"));

  rec(project, doc, t1); host.emit("change", {}); host.state.drag = null; host.emit("move-end");
  assert.ok(V.published(doc.id).some(v => v.id === "t1" || v.otherId === "t1"), "published markers persist seamlessly during commit handoff");
  assert.ok([...host.renderers].some(fn => fn(doc) !== null), "canvas marker renderer stays active during commit handoff");
  const postRes = checkNow(doc);
  assert.ok(postRes.violations.some(v => v.id === "t1" || v.otherId === "t1"), "post-commit DRC confirms committed violation");
  assert.deepEqual(sortSig(preCommitShown), sortSig(V.violations(doc.id)), "pre-commit preview matches post-commit violations");
}));

test("pre-commit preview supports pushed reroute/slide tracks and WaffleDRCMarkers transient geometry without mutating doc", () => {
  const t1 = track("s1", "SIG1", [[0, 0], [10, 0]], 0.2);
  const board = {kind: "pcb", id: "pcb_push", name: "Push", thickness: 1.6, layers: 2,
    outline: [[-5, -5], [20, -5], [20, 10], [-5, 10]], items: [t1, via("v1", "OBS", 5, 2.0, 0.8, 0.4)]};
  const rules = R.create({clearance: 0.25}), defs = new Map(), engine = O.create();
  assert.equal(engine.update(board, defs, rules, {to: 1}).violations.length, 0, "clean before push");

  const pushedTrack = track("s1", "SIG1", [[0, 1.5], [10, 1.5]], 0.2);
  const pv = engine.preview(board, defs, rules, {
    items: [t1], pushed: [pushedTrack], oldBoxes: new Map([["s1", [-0.1, -0.1, 10.1, 0.1]]])
  });
  assert.ok(pv.violations.some(v => v.type === "clearance" && (v.id === "s1" || v.otherId === "s1")),
    "pushed preview track detects clearance violation against OBS");
  assert.equal(engine.violations().length, 0, "committed engine violations unchanged");
  assert.deepEqual(board.items[0].points, [[0, 0], [10, 0]], "committed doc.items track untouched");

  const host = {drag: () => ({before: true, item: t1, preview: {pushed: [pushedTrack]}}),
    dragPreview: () => ({pushed: [pushedTrack]}), defs: () => defs, units: () => "mm", revision: () => 1};
  const drawn = [];
  const fakeCtx = new Proxy({moveTo(x, y) { drawn.push([x, y]); }, lineTo(x, y) { drawn.push([x, y]); }, measureText: () => ({width: 10})},
    {get: (o, k) => k in o ? o[k] : () => {}});
  const ren = M.renderFor(host, board, pv.violations, {preview: true});
  assert.ok(ren && typeof ren.overlay === "function", "renderFor produces overlay for preview violations");
  ren.overlay(fakeCtx, {options: {hidden: new Set(), transientGeometry: true}, scale: 20, worldViewport: () => [-5, -5, 20, 10]});
  assert.ok(drawn.some(([, y]) => Math.abs(y - 1.5) < 1e-6), "marker outline drawn at transient pushed y=1.5 instead of committed y=0");
});

test("adaptive onDragPause triggers preview without synchronous pointermove work, plus throttled fallback when adaptive is off", () => withClean(() => withFakeTimers(({fakeTimers}) => withMockDom(() => {
  const {project, doc, defs} = makeBoardProject("Sens", [], {
    id: "pcb_sens", name: "Sens", layers: 2, grid: 1, outline: [[-5, -5], [20, -5], [20, 20], [-5, 20]],
    items: [track("a1", "A", [[0, 0], [5, 0]], 0.2), track("a2", "B", [[0, 4], [5, 4]], 0.2)]
  }, R.create({clearance: 0.2}));
  J.touch(project); J.sync(project);
  const host = makeHost({project, doc, defs, selection: new Set(["a1"])});
  const previewTimers = () => [...fakeTimers.entries()].filter(([, t]) => t.ms === 120);
  const hasClr = () => V.violations(doc.id).some(v => v.type === "clearance" || v.type === "short");

  withFakeAdaptive(({fire}) => {
    startOnline(host, doc); fakeTimers.clear(); page.jobs.clear();
    const drag = {kind: "move", translation: {affected: [doc.items[0]]}};
    beginDrag(host, drag); doc.items[0].points = [[0, 4.05], [5, 4.05]];
    fire({type: "reset"}); host.emit("move-preview", drag);
    assert.equal(hasClr(), false, "no synchronous DRC run inside pointermove");
    assert.equal(previewTimers().length, 0, "fallback timer suppressed while adaptive sensor drives drag");
    fire({type: "pause", phase: "reset"});
    assert.equal(hasClr(), true, "adaptive onDragPause {type:'pause'} evaluates transient preview violations (preferring evt.type over evt.phase)");
    fire({type: "cancel"});
    assert.equal(hasClr(), false, "adaptive cancel clears transient preview violations");
  });

  withFakeAdaptive(() => {
    doc.items[0].points = [[0, 4.05], [5, 4.05]];
    const stickyDrag = {kind: "move", sticky: true, before: {}, translation: {affected: [doc.items[0]]}};
    beginDrag(host, stickyDrag); host.emit("move-preview", stickyDrag);
    assert.equal(hasClr(), false, "pointermove does not stall synchronously under fallback");
    const armed = previewTimers();
    assert.equal(armed.length, 1, "fallback settle timer armed when adaptive is off / sticky");
    for (const [id, t] of armed) { fakeTimers.delete(id); t.fn(); }
    page.settle();
    assert.equal(hasClr(), true, "fallback timer evaluates transient preview DRC");
    host.state.drag = null; doc.items[0].points = [[0, 0], [5, 0]]; host.emit("move-end");
    assert.equal(hasClr(), false, "fallback drag cancel clears preview");
  }, {enabled: false});

  withFakeAdaptive(() => {
    // Held between two clicks no button is down, so the sensor sees no pause: the timer has to show it.
    globalThis.WaffleAdaptive.speculate = () => null; startOnline(host, doc); fakeTimers.clear(); page.jobs.clear();
    for (const sticky of [true, false]) {
      const drag = {kind: "move", sticky, before: {}, translation: {affected: [doc.items[0]]}};
      beginDrag(host, drag); host.emit("move-preview", drag);
      assert.equal(previewTimers().length, sticky ? 1 : 0, sticky ? "a held move is previewed by the timer" : "a pressed one by the sensor");
      host.state.drag = null; host.emit("move-end"); fakeTimers.clear();
    }
  });
}))));

// ------------------------------------------------------------------ Part 2: Net-wide DRC (scoped API, sibling expansion, incremental S.nets, worker, checkNet)

function buildNetWideBoard() {
  const def = makePadDef("smd_tp", 1.0, 0.8), rules = R.create({clearance: 0.15});
  rules.list.push(
    makeRule("len-1", "length", "LenRule", {scope: Q("net", "LEN_BAD"), min: 10, max: 25}),
    makeRule("len-2", "length", "LenGood", {priority: 2, scope: Q("net", "LEN_GOOD"), min: 8, max: 20}),
    makeRule("ml-1", "matchedLengths", "MLGroup", {scope: Q("netclass", "BUS"), tolerance: 1.0, withinPair: true, pairTolerance: 0.5}),
    makeRule("del-1", "delay", "DelRule", {scope: Q("net", "LEN_BAD"), min: 80, max: 500}),
    makeRule("md-1", "matchedDelays", "MDGroup", {scope: Q("netclass", "BUS"), tolerance: 10}),
    makeRule("rd-1", "relativeDelay", "RelData", {scope: Q("net", "DATA_SIG"), scope2: Q("net", "CLK_REF"), minOffset: -5, maxOffset: 5}),
    makeRule("vc-1", "viaCount", "Max2Vias", {scope: Q("all"), max: 2}),
    makeRule("smt-1", "smtToPlane", "SmtPlane", {scope: Q("all"), max: 2.0}),
    makeRule("fpu-1", "fabricationTestpointUsage", "FabTP", {scope: Q("net", "TP_MISS"), required: true, minCount: 1, allowTop: true, allowBottom: true})
  );
  rules.netClasses = {BUS: ["ML_A", "ML_B", "ML_C"]};
  return makeBoardProject("NW", [def], {
    id: "pcb_nw", name: "NetWideBoard", thickness: 1.6, layers: 2, grid: 1,
    outline: [[-5, -5], [60, -5], [60, 40], [-5, 40]],
    items: [
      part("p_u1", "smd_tp", "U1", 0, 0, {"1": "U_NET"}),
      part("p_u2", "smd_tp", "U2", 10, 0, {"1": "U_NET"}),
      track("t_lb", "LEN_BAD", [[0, 10], [5, 10]], 0.2),
      track("t_lg", "LEN_GOOD", [[0, 15], [12, 15]], 0.2),
      track("t_mla", "ML_A", [[0, 20], [10, 20]], 0.2),
      track("t_mlb", "ML_B", [[0, 22], [19.5, 22]], 0.2),
      track("t_mlc", "ML_C", [[0, 24], [20, 24]], 0.2),
      track("t_clk", "CLK_REF", [[0, 28], [10, 28]], 0.2),
      track("t_dat", "DATA_SIG", [[0, 30], [3, 30]], 0.2),
      via("vb1", "VIA_BAD", 30, 0), via("vb2", "VIA_BAD", 32, 0), via("vb3", "VIA_BAD", 34, 0),
      track("vt_b", "VIA_BAD", [[30, 0], [34, 0]], 0.2),
      via("vg1", "VIA_GOOD", 30, 5),
      part("p_smt", "smd_tp", "U3", 40, 0, {"1": "SMT_NET"}),
      track("t_smt", "SMT_NET", [[40, 0], [46, 0]], 0.2),
      via("v_smt", "SMT_NET", 46, 0),
      part("p_tp", "smd_tp", "U4", 50, 0, {"1": "TP_MISS"})
    ]
  }, rules);
}

test("WaffleDRC.checkNets matches WaffleDRC.batch across all net-wide rules and expands matched-group & relativeDelay siblings", () => {
  const {project, doc, defs, rules} = buildNetWideBoard();
  const full = D.batch(doc, defs, rules, {project, types: R.NET_SCOPED_TYPES}), idx = R.itemNetIndex(doc);
  const fullByNet = nets => { const set = new Set(nets); return full.violations.filter(v => R.violationNets(v, idx).some(n => set.has(n))); };

  for (const net of ["U_NET", "LEN_BAD", "LEN_GOOD", "VIA_BAD", "VIA_GOOD", "SMT_NET", "TP_MISS", "DATA_SIG"]) {
    const r = D.checkNets(doc, defs, rules, [net], {project, netWideOnly: true});
    assert.deepEqual(sortSig(r.violations), sortSig(fullByNet(r.checkedNets)), "net-wide checkNets parity for " + net);
  }
  const mlRes = D.checkNets(doc, defs, rules, ["ML_C"], {project, netWideOnly: true});
  assert.deepEqual([...mlRes.checkedNets].sort(), ["ML_A", "ML_B", "ML_C"], "matchedLengths/matchedDelays sibling expansion covers entire BUS net class");
  assert.deepEqual(sortSig(mlRes.violations), sortSig(fullByNet(["ML_A", "ML_B", "ML_C"])), "ML_C sibling check matches full batch violations on BUS group");

  const rdRes = D.checkNets(doc, defs, rules, ["CLK_REF"], {project, netWideOnly: true});
  assert.ok(rdRes.checkedNets.includes("DATA_SIG"), "relativeDelay reference net expands to dependent signal DATA_SIG");
  assert.ok(rdRes.violations.some(v => v.type === "relativeDelay"), "flags DATA_SIG relativeDelay violation when checking CLK_REF");
});

test("incremental net-wide DRC via S.nets, WaffleDRCWorker, WaffleDRCView, and drc-net publication (plus waiver safety & checkNet)", async () => withClean(async () => {
  const {project, doc, defs, rules} = buildNetWideBoard();
  doc.drcWaivers = [{id: "w_cc", key: WaffleFindings.keyOf("layout.componentClearance", "Enc", ["p_smt"], "enc:box|flat"), check: "layout.componentClearance", holds: "always"}];
  J.touch(project); J.sync(project);
  const host = makeHost({project, doc, defs, selection: new Set(["t_lb"])});
  const fullBatch = () => D.batch(doc, defs, rules, {project, types: R.NET_SCOPED_TYPES}).violations;
  const pubNetWide = () => K.violations({doc: doc.id, source: "drc-net"}).map(v => v.raw);

  startOnline(host, doc);
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "initial online pass populates drc-net matching full batch");
  assert.equal(K.problemReport(project).stale.length, 0, "componentClearance waiver NOT staled by incremental drc-net");

  const routeU = track("t_unet", "U_NET", [[0, 0], [10, 0]]);
  doc.items.push(routeU); rec(project, doc, routeU); host.emit("change", {});
  const r1 = checkNow(doc);
  assert.equal(r1.mode, "incremental", "edit handled incrementally");
  assert.ok(!pubNetWide().some(v => v.type === "unrouted"), "routed U_NET cleared unrouted violation in drc-net");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after routing U_NET");

  const v2 = via("vg2", "VIA_GOOD", 31, 5), v3 = via("vg3", "VIA_GOOD", 32, 5);
  doc.items.push(v2, v3); rec(project, doc, [v2, v3]); checkNow(doc);
  assert.ok(pubNetWide().some(v => v.type === "viaCount" && /Net VIA_GOOD/.test(v.title)), "drc-net detects newly added viaCount violation on VIA_GOOD");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after adding vias");

  const mlc = doc.items.find(i => i.id === "t_mlc");
  mlc.points = [[0, 24], [30, 24]]; rec(project, doc, mlc); checkNow(doc);
  assert.ok(pubNetWide().some(v => v.type === "matchedLengths" && /^Net ML_B\b/.test(v.title)), "extending ML_C incrementally flags sibling ML_B in drc-net");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after ML_C lengthen");

  const singleRes = await V.checkNet("SMT_NET"), smtF = singleRes.violations.find(v => v.type === "smtToPlane");
  assert.ok(smtF && smtF.net === "SMT_NET", "checkNet('SMT_NET') reports smtToPlane violation with direct net");
  const actionRes = await host.act("drc-check-net");
  assert.ok(actionRes.nets.includes("LEN_BAD"), "drc-check-net command uses selected item's net LEN_BAD");
  assert.ok(actionRes.violations.some(v => v.type === "length"), "drc-check-net returns length violation");

  const wrNet = await W.check(project, doc, defs, {operation: "nets", nets: ["VIA_BAD"], netWideOnly: true, budget: 30}, {reader: J});
  assert.ok(wrNet.result.violations.some(v => v.type === "viaCount"), "worker operation 'nets' evaluates net-wide rules");
  const wrOnline = await W.check(project, doc, defs, {operation: "online", budget: 30, shorts: true}, {reader: J});
  assert.deepEqual(sortSig(wrOnline.netWide), sortSig(fullBatch()), "worker 'online' returns netWide parity");
}));

test("slideSession dp.preview + dp.hidden override protection, pause 2+ fresh boxes without opts.boxes mutation, and multi-item move-intent", () => withClean(() => withFakeAdaptive(({fire}) => {
  const {project, doc, defs, rules} = makeBoardProject("SlideMultiPause", [makePadDef()], {
    items: [track("t_move", "N1", [[0, 0], [6, 0]]), track("t_shove", "N2", [[0, 3], [6, 3]]), track("t_victim", "N3", [[0, 5], [6, 5]])]
  }, R.defaults());
  const host = makeHost({project, doc, defs, selection: new Set(["t_move"])});
  const origBoxes = boxIndex(doc, defs), snapShove = [...origBoxes.get("t_shove")], tMove = doc.items.find(i => i.id === "t_move");
  const rP1 = O.preview(doc, defs, rules, {
    items: [tMove], oldBoxes: new Map([["t_move", origBoxes.get("t_move")]]),
    preview: [{id: "t_move", net: "N1", layer: "Top", width: 0.25, points: [[0, 4.7], [6, 4.7]]}],
    pushed: [track("t_shove", "N2", [[0, 1.5], [6, 1.5]])], hidden: new Set(["t_move"])
  }, {project, boxes: origBoxes});
  assert.deepEqual(origBoxes.get("t_shove"), snapShove, "opts.boxes is never mutated by preview");
  assert.ok(rP1.violations.some(v => v.type === "clearance" && (v.id === "t_move" || v.otherId === "t_move")), "dp.preview geometry near t_victim is checked and not clobbered by hidden d.item");

  startOnline(host, doc);
  const tExtra = track("t_extra", "N4", [[20, 0], [24, 0]]);
  doc.items.push(tExtra); rec(project, doc, tExtra); checkNow(doc);
  const preDragSig = sortSig(V.violations(doc.id));

  const drag = {kind: "move"};
  beginDrag(host, drag);
  tMove.points = [[0, 4.65], [6, 4.65]]; tExtra.points = [[20, 4.65], [24, 4.65]];
  drag.lastDelta = [0, 4.65]; drag.translation = {affected: [tMove, tExtra]};
  host.state.selection = new Set(["t_move", "t_extra"]);
  host.state.dragPreview = {
    preview: [{id: "t_move", net: "N1", layer: "Top", width: 0.25, points: [[0, 4.7], [6, 4.7]]}],
    pushed: [{id: "t_shove", net: "N2", layer: "Top", width: 0.25, points: [[0, 4.72], [6, 4.72]]}],
    hidden: new Set(["t_move"])
  };
  host.emit("move-preview", drag); fire({type: "pause"});
  const markersP1 = V.violations(doc.id);
  assert.ok(markersP1.some(v => v.id === "t_move" || v.otherId === "t_move"), "multi-item move-intent past 3px evaluates t_move");
  assert.ok(markersP1.some(v => v.id === "t_shove" || v.otherId === "t_shove"), "pause 1 evaluates pushed t_shove");

  const ctxP1 = {clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, stroke() {}, fill() {}, setLineDash() {}, set lineWidth(_) {}, set strokeStyle(_) {}, set fillStyle(_) {}, set globalAlpha(_) {}};
  assert.doesNotThrow(() => M.renderFor?.(ctxP1, host, doc, {scale: 10, offsetX: 0, offsetY: 0, width: 400, height: 400}));

  tMove.points = [[0, 0.2], [6, 0.2]]; tExtra.points = [[0, 4.7], [6, 4.7]];
  host.state.dragPreview = {preview: [], pushed: [], hidden: new Set()}; fire({type: "pause"});
  assert.ok(V.violations(doc.id).some(v => v.id === "t_extra" || v.otherId === "t_extra"), "all dragged items from expanded post-3px selection are checked");
  tMove.points = [[0, 0], [6, 0]]; tExtra.points = [[20, 0], [24, 0]];
  host.state.drag = null; host.state.dragPreview = null; fire({type: "cancel"});
  assert.deepEqual(sortSig(V.violations(doc.id)), preDragSig, "cancel restores exact pre-drag findings and clears transient drag violations cleanly");

  const boxesP2 = boxIndex(doc, defs), moveNearOrigShove = track("t_move", "N1", [[0, 3.05], [6, 3.05]]);
  let cachedBoxIndex = null;
  const pA = O.preview(doc, defs, rules, {
    items: [moveNearOrigShove], oldBoxes: new Map([["t_move", boxesP2.get("t_move")]]),
    pushed: [track("t_shove", "N2", [[0, -5], [6, -5]])], hidden: new Set(), boxIndex: cachedBoxIndex
  }, {project, boxes: boxesP2, boxIndexSink: idx => { cachedBoxIndex = idx; }});
  assert.equal(pA.violations.some(v => v.id === "t_shove" || v.otherId === "t_shove"), false, "pause 1 shoved t_shove away -> clear");
  const pB = O.preview(doc, defs, rules, {
    items: [moveNearOrigShove], oldBoxes: new Map([["t_move", boxesP2.get("t_move")]]), pushed: [], hidden: new Set(), boxIndex: cachedBoxIndex
  }, {project, boxes: boxesP2});
  assert.ok(pB.violations.some(v => v.id === "t_shove" || v.otherId === "t_shove"), "pause 2 unshoved t_shove returns to original box and is found via clean static boxIndex");
})));

test("pour and plane clearance preservation during drag preview and hosted mid-drag worker reply safety", async () => withClean(async () => {
  const {project, doc, defs, rules} = makeBoardProject("PourHosted", [makePadDef()], {
    items: [track("t_a", "NET1", [[0, 0], [10, 0]]), globalThis.WafflePolygonPour.make([[0, 2], [20, 2], [20, 12], [0, 12]], {id: "p_gnd", net: "GND", layer: "Top", pourIndex: 1})]
  }, R.defaults());
  const basePour = {id: "t_a", otherId: "p_gnd", type: "pourClearance", typeTitle: "Pour Clearance", what: "Pour clearance", severity: "error", title: "Pour clearance", at: [5, 2], clearance: {actual: 0.05, required: 0.2}};
  const basePlane = {id: "t_a", otherId: "pln_1", type: "pourClearance", typeTitle: "Pour Clearance", what: "Plane clearance", severity: "error", title: "Plane clearance", at: [5, 3], clearance: {actual: 0.05, required: 0.2}};
  const boxes = boxIndex(doc, defs);
  const rPrev = O.preview(doc, defs, rules, {items: [track("t_a", "NET1", [[0, 0.5], [10, 0.5]])], oldBoxes: new Map([["t_a", boxes.get("t_a")]])},
    {project, boxes, baseViolations: [basePour, basePlane]});
  assert.ok(rPrev.violations.includes(basePour) && rPrev.violations.includes(basePlane), "Pour & Plane clearance preserved across evaluatePreview");

  const hProj = makeBoardProject("HostedMidDrag", [makePadDef()], {
    // (Short-Circuit and Un-Routed Net come from the editor's connectivity, which this host has not: left out online.)
    ruleCheckSelection: {batch: [], online: ["short", "unrouted"]},
    items: [track("t1", "N1", [[0, 0], [6, 0]]), track("t2", "N2", [[0, 4], [6, 4]])]
  }, R.defaults());
  const host = makeHost({project: hProj.project, doc: hProj.doc, defs: hProj.defs, selection: new Set(["t1"])});
  let workerCall = 0, resolveSecond;
  const workerReply = id => ({complete: true, violations: [{id, type: "width", typeTitle: "Width", severity: "warning", title: id, at: [1, 1], serial: ++workerCall}], serials: [workerCall], pours: [], pourSerials: [], wantsStore: false, netWide: []});
  await withHostedMock(() => workerCall === 0 ? Promise.resolve(workerReply("t_init")) : new Promise(res => { resolveSecond = () => res(workerReply("t_next")); }),
  async () => {
    await withFakeAdaptive(async ({fire}) => {
      V.attach(host); V.setEnabled(true);
      const paintsBefore = host.state.invalidated;
      await V.check(undefined, hProj.doc, true);
      assert.ok(V.violations(hProj.doc.id).some(v => v.id === "t_init"), "initial hosted worker reply published");
      assert.ok(host.state.invalidated > paintsBefore, "the reply's new markers ask for the board to be painted again");
      beginDrag(host, {kind: "move", translation: {affected: [hProj.doc.items[0]]}});
      hProj.doc.items[0].points = [[0, 4.05], [6, 4.05]]; fire({type: "pause"});
      assert.ok(V.violations(hProj.doc.id).some(v => v.type === "clearance" || v.type === "short"), "live drag preview marker active");
      host.state.revisions++;
      const midPromise = V.check(undefined, hProj.doc, true);
      await Promise.resolve(); resolveSecond(); await midPromise;
      assert.ok(V.violations(hProj.doc.id).some(v => v.type === "clearance" || v.type === "short"), "mid-drag hosted worker reply does NOT clobber transient canvas preview markers");
      hProj.doc.items[0].points = [[0, 0], [6, 0]]; host.state.drag = null; fire({type: "cancel"});
      const afterCancel = V.violations(hProj.doc.id);
      assert.ok(afterCancel.some(v => v.id === "t_next") && !afterCancel.some(v => v.id === "t_init"), "cancel restores updated worker findings cleanly");
    });
  });
}));

test("a short of poured copper is listed once after Manual DRC and after a check of its net", async () => withClean(async () => {
  const box = [[0, 2], [20, 2], [20, 12], [0, 12]];
  const {project, doc, defs} = makeBoardProject("Poured short", [], {
    items: [globalThis.WafflePolygonPour.make(box, {id: "p_gnd", net: "GND", layer: "Top"}), track("t_x", "X", [[5, 5], [9, 5]]), track("t_y", "Y", [[7, 5], [7, 1]])]
  }, R.create({clearance: .2}));
  doc.pcbDrawing = {annotations: {}, pours: [globalThis.WafflePCBPours.region([box], "Top", "GND", {polygon: "p_gnd"})]};
  J.touch(project); J.sync(project);
  const host = makeHost({project, doc, defs});
  // The board worker's own check, in this thread; its reply is a copy, as from a worker.
  await withHostedMock(async (d, defs, project, still, o) => structuredClone(await W.check(project, d, defs, {preferences: {}, ...o}, {reader: J})), async () => {
    V.attach(host); V.setEnabled(true);
    const shorts = () => V.violations(doc.id).filter(v => v.type === "short").map(v => (v.poured ? "poured " : "") + v.subject.nets.join("+")).sort();
    const result = await V.run();
    assert.equal(result.violations.filter(v => v.type === "short" && v.poured).length, 2, "the reply holds them with the board's own");
    assert.deepEqual(shorts(), ["X+Y", "poured GND+X", "poured GND+Y"]);
    for (const net of ["X", "GND"]) {
      assert.ok((await V.checkNet(net)).violations.some(v => v.poured && v.type === "short"));
      assert.deepEqual(shorts(), ["X+Y", "poured GND+X", "poured GND+Y"], "after a check of " + net);
    }
  });
}));

test("un-routed findings publish while the board worker has sent no net-wide list", async () => withClean(async () => {
  const {project, doc, defs} = makeBoardProject("No net-wide list", [], {
    items: [track("t1", "OPEN", [[0, 0], [5, 0]]), track("t2", "OPEN", [[0, 10], [5, 10]])]
  }, R.create());
  J.touch(project); J.sync(project);
  await withHostedMock(async () => ({violations: [], complete: true}), async () => {
    let shorts;
    try {
      globalThis.WaffleFollow = {...F, client(c) { if (c.id === "drc-shorts") shorts = c; }};
      V.attach(makeHost({project, doc, defs})); V.setEnabled(true);
      await V.check(undefined, doc, true);
      assert.ok(shorts.due(doc));
      for (const work = shorts.start(doc); !work.next().done;);
      assert.deepEqual(K.violations({doc: doc.id, source: "drc-net"}).map(v => v.raw.type), ["unrouted"]);
    } finally { globalThis.WaffleFollow = F; }
  });
}));

test("a hold covers the answer of the check that is under way: it is shown at the release, and nothing is asked twice", async () => withClean(async () => {
  const {project, doc, defs} = makeBoardProject("Held answer", [], {items: [track("t1", "N1", [[0, 0], [6, 0]])], ruleCheckSelection: {batch: [], online: ["short", "unrouted"]}}, R.defaults());
  J.touch(project); J.sync(project);
  const wide = {id: "t1", type: "width", typeTitle: "Width", severity: "warning", title: "Too wide", at: [1, 1]}, shown = () => V.violations(doc.id).map(v => v.id);
  const wait = () => new Promise(done => setTimeout(done, 30));
  let asked = 0, reply;
  await withHostedMock(() => { asked++; return new Promise(done => { reply = () => done({violations: [wide], complete: true}); }); }, async () => {
    startOnline(makeHost({project, doc, defs}), doc, false); F.plan("drc");
    await wait();
    assert.equal(asked, 1, "the check is under way");
    const release = F.hold("check", {owner: "test", reason: "a preview is on its way"});
    reply(); await wait();
    assert.deepEqual([shown(), F.pending("drc", doc)], [[], true], "the answer waits");
    F.plan("drc-certs");
    release(); await wait();
    assert.deepEqual([shown(), F.state("drc", doc), asked], [["t1"], "current", 1]);
  });
}));

test("a check that failed says so, and WaffleFollow holds its error: the board worker's, the shorts' and the pours'", async () => withClean(async () => {
  const live = globalThis.WaffleConnectivityLive, online = globalThis.WaffleDRCOnline, warn = console.warn, box = [[0, 2], [20, 2], [20, 12], [0, 12]], good = async () => ({violations: [], complete: true});
  const fails = async (id, reply, before = () => {}) => {
    const {project, doc, defs} = makeBoardProject("Failed " + id, [], {items: [track("t1", "N1", [[0, 0], [6, 0]]), globalThis.WafflePolygonPour.make(box, {id: "p", net: "GND", layer: "Top"})]}, R.defaults());
    doc.pcbDrawing = {annotations: {}, pours: [globalThis.WafflePCBPours.region([box], "Top", "GND", {polygon: "p"})]};
    J.touch(project); J.sync(project); before();
    const told = [], host = makeHost({project, doc, defs}); host.info = text => told.push(text);
    const check = async () => {
      startOnline(host, doc, false); F.plan(id, {now: true});
      // (another check of the board can still be under way when this one has failed)
      for (let n = 0; n < 2000 && (F.state(id, doc) !== "failed" || V.status() === "Checking…"); n++) await new Promise(done => setTimeout(done, 1));
      assert.deepEqual([F.fault(id, doc)?.message, V.status(), told.filter(text => text === "no " + id).length], ["no " + id, "DRC unavailable", 1], id);
    };
    await (reply ? withHostedMock(reply, check) : check());
    F.reset();
  };
  console.warn = () => {};
  try {
    await fails("drc", async () => { throw Error("no drc"); });
    await fails("drc-shorts", good, () => { globalThis.WaffleConnectivityLive = {...live, stages() { throw Error("no drc-shorts"); }}; });
    await fails("pour-drc", null, () => { globalThis.WaffleDRCOnline = {...online, pourSteps() { throw Error("no pour-drc"); }}; });
  } finally { globalThis.WaffleConnectivityLive = live; globalThis.WaffleDRCOnline = online; console.warn = warn; }
}));

test("a connectivity pass that failed leaves its last findings listed, and says that they are out of date", async () => withClean(async () => {
  const live = globalThis.WaffleConnectivityLive, warn = console.warn;
  const {project, doc, defs} = makeBoardProject("Failed later", [], {items: [track("t1", "OPEN", [[0, 0], [5, 0]]), track("t2", "OPEN", [[0, 10], [5, 10]])]}, R.create());
  J.touch(project); J.sync(project);
  const said = async text => { for (let n = 0; n < 2000 && V.status() !== text; n++) await new Promise(done => setTimeout(done, 1)); return [V.status(), K.violations({doc: doc.id, source: "drc-net"}).map(v => v.raw.type)]; };
  const move = () => { doc.items[0].points[1][0] += .1; rec(project, doc, doc.items[0]); };
  console.warn = () => {};
  await withHostedMock(async () => ({violations: [], complete: true}), async () => {
    const host = makeHost({project, doc, defs}); startOnline(host, doc, false); F.plan("drc", {now: true});
    assert.deepEqual(await said(null), [null, ["unrouted"]]);
    try {
      globalThis.WaffleConnectivityLive = {...live, stages() { throw Error("no connectivity"); }};
      move(); host.emit("change"); F.plan("drc", {now: true}); F.plan("drc-shorts", {now: true});
      assert.deepEqual(await said("DRC: results out of date"), ["DRC: results out of date", ["unrouted"]]);
    } finally { globalThis.WaffleConnectivityLive = live; console.warn = warn; }
    F.plan("drc-shorts", {now: true});
    assert.deepEqual(await said(null), [null, ["unrouted"]], "the next pass ends well");
  });
}));

test("switching Online DRC off cancels in-flight connectivity and clears its failure, and a failed board is not retried on replan", async () => withClean(async () => {
  const live = globalThis.WaffleConnectivityLive, warn = console.warn;
  const {project, doc, defs} = makeBoardProject("Cancel and retry", [], {items: [track("t1", "OPEN", [[0, 0], [5, 0]]), track("t2", "OPEN", [[0, 10], [5, 10]])]}, R.create());
  J.touch(project); J.sync(project);
  const tick = () => new Promise(done => setTimeout(done, 15));
  console.warn = () => {};
  await withHostedMock(async () => ({violations: [], complete: true}), async () => {
    const host = makeHost({project, doc, defs});
    let stepped = 0;
    try {
      globalThis.WaffleConnectivityLive = {...live, *stages(...a) { stepped++; yield true; return yield* live.stages(...a); }};
      startOnline(host, doc, false); F.plan("drc", {now: true});
      for (let n = 0; n < 200 && !stepped; n++) await new Promise(done => setTimeout(done, 1));
      assert.equal(stepped, 1, "connectivity started and yielded");
      V.setEnabled(false);
      await tick(); await tick();
      assert.equal(F.running("drc-shorts"), false, "in-flight connectivity was cancelled");
      assert.deepEqual(K.violations({doc: doc.id, source: "drc-net"}), [], "nothing republished while Online DRC is off");
      let tries = 0;
      globalThis.WaffleConnectivityLive = {...live, stages() { tries++; throw Error("no connectivity"); }};
      V.setEnabled(true); F.plan("drc", {now: true}); F.plan("drc-shorts", {now: true});
      for (let n = 0; n < 2000 && F.state("drc-shorts", doc) !== "failed"; n++) await new Promise(done => setTimeout(done, 1));
      assert.equal(tries, 1);
      F.replan(); await tick(); await tick();
      assert.equal(tries, 1, "replan does not retry a failed connectivity pass on the same revision");
      V.setEnabled(false);
      assert.equal(F.state("drc-shorts", doc), "old", "switching Online DRC off clears the failure");
    } finally { globalThis.WaffleConnectivityLive = live; console.warn = warn; }
  });
}));

test("net checks and waiver requests stay on their original board", async () => withClean(async () => {
  const source = makeBoardProject("Delayed net check", [], {
    items: [track("t1", "NET A", [[0, 0], [5, 0]], .025)]
  }, R.create());
  const host = makeHost(source), saved = {WaffleDRC, WaffleDRCWaivers, WaffleLazy:globalThis.WaffleLazy};
  V.attach(host);
  V.setEnabled(false);
  const active = [];
  try {
    globalThis.WaffleDRC = {...D, prepare:() => Promise.resolve()};
    globalThis.WaffleLazy = {need:async () => { globalThis.WaffleDRCWaivers = {manage:h => active.push(h.doc())}; }};
    const start = () => {
      globalThis.WaffleDRCWaivers = null;
      return Promise.all([host.act("drc-check-net", "NET A"), host.act("drc-waivers")]);
    };
    const before = host.state.infos.length, pending = start(), copy = A.clone(source.project);
    host.project = () => copy;
    host.doc = () => copy.documents[0];
    host.emit("replace");
    assert.equal((await pending)[0], null);
    assert.equal(host.state.infos.length, before);
    assert.deepEqual(active, []);
    assert.equal(V.violations(source.doc.id).length, 0);
    const edited = V.checkNet("NET A");
    host.state.revisions++;
    assert.equal(await edited, null);
    assert.ok((await start())[0]);
    assert.equal(active.length, 1);
    assert.equal(active[0], host.doc());
  } finally { Object.assign(globalThis, saved); }
}));

test("pending DRC worker and short checks ignore a replacement board with matching IDs", async () => withClean(async () => {
  const source = makeBoardProject("Hosted", [], {items:[track("t1", "A", [[0, 0], [5, 0]])]}, R.defaults());
  const copy = A.clone(source.project), replacement = makeHost({project:copy, doc:copy.documents[0], defs:source.defs});
  const saved = {WaffleLazy:globalThis.WaffleLazy, WaffleConnectivityLive, WaffleFollow};
  const requests = [];
  await withHostedMock(async d => { requests.push(d); return {result:{violations:[]}}; }, async () => {
    let shorts;
    const worker = WaffleLivePourClient;
    try {
      globalThis.WaffleFollow = {...F, client(c) { if (c.id === "drc-shorts") shorts = c; }};
      globalThis.WaffleConnectivityLive = null;
      globalThis.WaffleLazy = {modules:() => ["WaffleConnectivityLive"], need:async name => {
        if (name === "WaffleConnectivityLive") throw Error("short check failed");
        globalThis.WaffleLivePourClient = worker;
      }};
      const start = host => {
        V.attach(host);
        shorts.due(host.doc());
        globalThis.WaffleLivePourClient = null;
        return V.checkNet("A");
      };
      const pending = start(makeHost(source));
      V.attach(replacement);
      assert.equal(await pending, null);
      assert.equal(requests.length, 0, "the old job never starts a worker mirror");
      assert.ok(!replacement.state.infos.includes("short check failed"));
      assert.ok(await start(replacement));
      assert.equal(requests.length, 1);
      assert.equal(requests[0], replacement.doc());
      assert.ok(replacement.state.infos.includes("short check failed"), "a current failure is reported");
    } finally { Object.assign(globalThis, saved); }
  });
}));

test("a net check that could not measure all copper does not say passed", async () => withClean(async () => {
  const {project, doc, defs} = makeBoardProject("NetNotFull", [], {items: [track("t1", "A", [[0, 0], [5, 0]]), {id: "x", kind: "graphic", layer: "Top", net: "B", points: [[0, 9], [5, 9]], width: 0}]}, R.create()), host = makeHost({project, doc, defs});
  startOnline(host, doc);
  await V.checkNet("A");
  assert.equal(host.state.infos.at(-1), "Net A: no DRC violations. Not everything was checked: Clearance: 1 copper object with an unsupported shape was not checked.");
  doc.items.pop(); rec(project, doc, []);
  await V.checkNet("A");
  assert.equal(host.state.infos.at(-1), "Net A: no DRC violations");
}));

test("WaffleDRCView.checkNet netWideOnly, partial opts.types, unchecked board, and short preservation", async () => withClean(async () => {
  const def = makePadDef(), r = R.create();
  r.list.push(makeRule("len1", "length", "Len", {scope: Q("all"), min: 20, max: 100}), makeRule("via1", "viaCount", "MaxVias", {scope: Q("all"), max: 0}));
  const {project, doc, defs} = makeBoardProject("CheckNetSafety", [def], {
    items: [part("p1", "d_smd", "U1", 0, 0, {"1": "NET A"}), track("t1", "NET A", [[0, 0], [5, 0]]), via("v1", "NET A", 5, 0), track("t_short_b", "NET B", [[2, -0.05], [4, 0.05]])]
  }, r);
  startOnline(makeHost({project, doc, defs}), doc);
  assert.ok(V.violations(doc.id).some(v => v.type === "short" || v.type === "clearance"), "initial local short/clearance present");
  assert.ok(K.violations({doc: doc.id, source: "drc-net"}).some(x => x.raw.type === "length"), "initial length net-wide finding published");

  const nwOnly = await V.checkNet("NET A", {netWideOnly: true});
  assert.ok(nwOnly.violations.some(v => v.type === "viaCount"), "checkNet netWideOnly returns net-wide violations");
  assert.ok(V.violations(doc.id).some(v => v.type === "short" || v.type === "clearance"), "netWideOnly preserves local markers");

  await V.checkNet("NET A", {types: ["viaCount"]});
  const pubAfterPartial = K.violations({doc: doc.id, source: "drc-net"}).map(x => x.raw);
  assert.ok(pubAfterPartial.some(v => v.type === "length") && pubAfterPartial.some(v => v.type === "viaCount"), "partial opts.types preserves unchecked findings and adds requested type");

  const withLocal = await V.checkNet("NET A");
  assert.ok(withLocal.violations.some(v => v.type === "short" || v.type === "clearance"), "local checkNet retains local short/clearance findings");
  assert.ok(V.violations(doc.id).some(v => v.type === "short"), "short finding not dropped after checkNet merge");

  const unchkProj = makeBoardProject("UncheckedBoard", [def], {items: [part("p_u", "d_smd", "U9", 0, 0, {"1": "NET A"}), via("v_u", "NET A", 5, 0)]}, r);
  V.attach(makeHost({project: unchkProj.project, doc: unchkProj.doc, defs: unchkProj.defs})); V.setEnabled(false);
  assert.equal(V.violations(unchkProj.doc.id).length, 0, "board initially has no current local markers when Online DRC is off");
  const unchkRes = await V.checkNet("NET A");
  assert.ok(unchkRes.violations.some(v => v.type === "viaCount"), "checkNet still evaluates on unchecked board");
  assert.equal(V.violations(unchkProj.doc.id).length, 0, "checkNet must NOT mark unchecked board readyAt/current");
  V.setEnabled(true);
  assert.equal(V.status(), "Checking…", "unchecked board still needs full check when Online DRC turns on");
}));

test("schematic-only edit invalidation, NET_SCOPED_TYPES recompile, netSubDocument, waivers regex, and direct net fields", () => withClean(() => {
  const rules = R.create();
  rules.list.push(makeRule("len_cls", "length", "ClassLen", {scope: Q("netclass", "LongClass"), min: 25, max: 100}));
  const proj = A.project("SchOnly"), padDef = makePadDef();
  proj.library.push(padDef);
  const sch = proj.documents.find(d => d.kind === "schematic"), pcb = proj.documents.find(d => d.kind === "pcb");
  const nl1 = {id: "nl_sig", kind: "netlabel", text: "SIG", x: 5, y: 5}, nl2 = {id: "nl_sig2", kind: "netlabel", text: "SIG2", x: 25, y: 5};
  sch.items.push({id: "w_sig", kind: "wire", points: [[0, 5], [10, 5]]}, nl1, {id: "w_sig2", kind: "wire", points: [[20, 5], [30, 5]]}, nl2);
  pcb.items.push(part("p1", "d_smd", "U1", 0, 0, {"1": "SIG"}), track("t_sig", "SIG", [[0, 0], [5, 0]]));
  globalThis.WaffleSignals?.attach?.(proj);
  A.validate(proj); R.store(pcb, proj, rules); J.touch(proj); J.sync(proj);
  const defs = new Map(proj.library.map(d => [d.id, d])), eng = O.create(), c0 = J.changed(pcb, null);
  const r0 = eng.update(pcb, defs, rules, {to: c0.seq, ids: c0.ids, items: c0.items, journal: J, batch: false}, {project: proj});
  assert.equal((r0.netWide || []).some(v => v.type === "length"), false, "before schematic directive, SIG not in LongClass");

  nl1.netClass = "LongClass"; rec(proj, sch, nl1);
  const chAfterSch = J.changed(pcb, eng.at());
  assert.equal(chAfterSch.ids.size, 0, "PCB dirty items empty after schematic-only edit");
  const r1 = eng.update(pcb, defs, rules, {from: eng.at(), to: chAfterSch.seq, ids: chAfterSch.ids, items: chAfterSch.items, journal: J, batch: false}, {project: proj});
  assert.ok((r1.netWide || []).some(v => v.type === "length" && v.net === "SIG"), "schematic-only edit rebuilds state.compiled and emits length finding on SIG");

  startOnline(makeHost({project: proj, doc: pcb, defs}), pcb);
  assert.ok(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG"), "V.check starts with LongClass length violation");
  const sig2Trk = track("t_sig2", "SIG2", [[0, 5], [5, 5]]);
  pcb.items.push(sig2Trk); rec(proj, pcb, sig2Trk); checkNow(pcb);
  assert.equal(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG2"), false, "SIG2 initially not in LongClass");
  nl2.netClass = "LongClass"; rec(proj, sch, nl2);
  assert.equal(V.status(), "Checking…", "schematic-only edit invalidates WaffleDRCView current(pcb) via v.others");
  const rViewSch = checkNow(pcb);
  assert.ok(rViewSch && rViewSch.mode !== "none", "WaffleDRCView re-checks board after schematic-only edit");
  assert.ok(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG2"), "WaffleDRCView updates netWide on schematic-only edit");
  const loose = {id: "w_loose", kind: "wire", points: [[40, 40], [50, 40]]};
  sch.items.push(loose); rec(proj, sch, loose);
  assert.notEqual(V.status(), "Checking…", "a schematic wire that changes no directive leaves the board current (rules.js outsideReads)");
  // The board worker's mirror gives the versions it is sent to its change summary, which reads others as the
  // journal writes it ("items,fields", edit-summary.js stampOf): the request carries the journal's versions,
  // not the view's token for others (drc-view.js othersOf).
  const win = globalThis.window, client = globalThis.WaffleLivePourClient;
  let sent;
  globalThis.window = {document: {}};
  globalThis.WaffleLivePourClient = {check: (d, defs, project, still, options) => { sent = options.version; return new Promise(() => {}); }};
  try { V.check(undefined, pcb, false); } finally { globalThis.window = win; globalThis.WaffleLivePourClient = client; }
  assert.equal(sent?.others, J.documentVersions(pcb, proj, true).others, "the worker request carries the journal's others");
  // An engine seeded by Manual DRC (seed) knows what its rules read outside the board as a full pass does:
  // a schematic wire after it is checked incrementally, not as "other document changed".
  const seeded = O.create();
  seeded.seed(pcb, defs, rules, [], J.changed(pcb, null).seq, undefined, undefined, undefined, proj, {journal: J, ordered: true});
  const loose2 = {id: "w_loose2", kind: "wire", points: [[40, 44], [50, 44]]};
  sch.items.push(loose2); rec(proj, sch, loose2);
  const afterSeed = J.changed(pcb, seeded.at());
  const rSeed = seeded.update(pcb, defs, rules, {from: seeded.at(), to: afterSeed.seq, ids: afterSeed.ids, items: afterSeed.items, journal: J, batch: false}, {project: proj});
  assert.notEqual(rSeed.mode, "full", "a schematic wire after a seed is no full pass: " + rSeed.why);

  const rulesComp = R.create();
  rulesComp.list.push(makeRule("smt_u2", "smtToPlane", "CompSmt", {scope: Q("component", "U2"), max: 1.0}));
  const proj2 = makeBoardProject("ScopedNetRecompile", [padDef], {
    items: [part("p1", "d_smd", "U1", 0, 0, {"1": "S1"}), track("t_s1", "S1", [[0, 0], [8, 0]]), via("v_s1", "S1", 8, 0)]
  }, rulesComp);
  J.touch(proj2.project); J.sync(proj2.project);
  const eng2 = O.create(), sc0 = J.changed(proj2.doc, null);
  const e0 = eng2.update(proj2.doc, proj2.defs, proj2.rules, {to: sc0.seq, ids: sc0.ids, items: sc0.items, journal: J, batch: false}, {project: proj2.project});
  assert.equal((e0.netWide || []).some(v => v.type === "smtToPlane"), false, "U1 not matched by CompSmt");
  proj2.doc.items[0].ref = "U2"; J.record(proj2.project, {doc: proj2.doc, items: [proj2.doc.items[0]]});
  const sc1 = J.changed(proj2.doc, eng2.at());
  const e1 = eng2.update(proj2.doc, proj2.defs, proj2.rules, {from: eng2.at(), to: sc1.seq, ids: sc1.ids, items: sc1.items, journal: J, batch: false}, {project: proj2.project});
  assert.ok((e1.netWide || []).some(v => v.type === "smtToPlane" && v.net === "S1"), "NET_SCOPED_TYPES recompiles state.compiled on component edit and triggers smtToPlane violation");

  const twoPadDef = makeTwoPadDef();
  const bridgeProj = makeBoardProject("BridgeUnrouted", [twoPadDef], {
    items: [part("p1", "d_two", "U1", 0, 0, {"1": "N_BR", "2": "N_BR"}), track("t_unass", "", [[0, 0], [10, 0]])]
  }, R.defaults());
  const sub = R.netSubDocument(bridgeProj.doc, bridgeProj.defs, new Set(["N_BR"]), {keepUnassigned: true});
  assert.ok(sub.items.some(i => i.id === "t_unass"), "netSubDocument preserves unassigned copper when keepUnassigned:true");
  const unroutedRes = D.batch(sub, bridgeProj.defs, bridgeProj.rules, {project: bridgeProj.project, types: ["unrouted"]});
  assert.equal(unroutedRes.violations.filter(v => v.type === "unrouted").length, 0, "unassigned track touching N_BR pads bridges unrouted cleanly inside netSubDocument");

  // A net's own words are its key: one with spaces is read whole from the title.
  const spaced = title => WaffleDRCFindings.fromDRC({type: "viaCount", id: "wv1", title, at: [5, 0]}, "b").key;
  assert.equal(spaced("Net CLK 25M has 4 vias (max 2)"), WaffleFindings.keyOf("layout.viaCount", "", [], "net:CLK 25M"));
  assert.equal(WaffleDRCFindings.fromDRC({type: "fabricationTestpointUsage", ruleName: "R", id: "z", title: "Net CLK 25M missing fabrication testpoint"}, "b").key,
    "layout.fabricationTestpointUsage:23a65fb6c9a7a17c", "saved with waivers");

  const pEmit = R.create();
  pEmit.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
  pEmit.list.push(
    makeRule("vc", "viaCount", "VC", {scope: Q("all"), max: 0}),
    makeRule("ftp", "fabricationTestpointUsage", "FTP", {scope: Q("all"), required: true}),
    makeRule("atp", "assemblyTestpointUsage", "ATP", {scope: Q("all"), required: true}),
    makeRule("md_dp", "matchedDelays", "MDP", {scope: Q("diffpair", "DP"), tolerance: 100, withinPair: true, pairTolerance: 1.0})
  );
  const tpProj = makeBoardProject("EmitNetFields", [twoPadDef], {
    items: [part("u1", "d_two", "U1", 0, 0, {"1": "NET_EMIT", "2": "NET_EMIT"}), track("t_e", "NET_EMIT", [[0, 0], [10, 0]]),
      via("v_e", "NET_EMIT", 5, 0), track("t_dpp", "DP_P", [[0, 15], [10, 15]], 0.2), track("t_dpn", "DP_N", [[0, 16], [25, 16]], 0.2)]
  }, pEmit);
  const tpRes = D.batch(tpProj.doc, tpProj.defs, tpProj.rules, {project: tpProj.project, types: ["viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage", "matchedDelays"]});
  for (const type of ["viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage"]) {
    const f = tpRes.violations.find(v => v.type === type);
    assert.ok(f && f.net === "NET_EMIT", type + " directly emits v.net without regex fallback");
  }
  const skewV = tpRes.violations.find(v => v.type === "matchedDelays" && v.what === "Phase skew");
  assert.ok(skewV && skewV.subject?.nets?.includes("DP_P") && skewV.subject?.nets?.includes("DP_N"), "Phase skew directly emits subject.nets");

  if (globalThis.WaffleTiming?.relativeDelayViolations) {
    const tvRules = R.create(), xsProj = A.project("XSProj");
    xsProj.library.push(padDef, twoPadDef);
    const xsDoc = xsProj.documents.find(d => d.kind === "pcb");
    xsDoc.items.push(
      part("u_x1", "d_smd", "UX1", 0, 0, {"1": "XS_A"}),
      part("u_xr", "d_two", "RX1", 10, 0, {"1": "XS_A", "2": "XS_B"}),
      part("u_x2", "d_smd", "UX2", 25, 0, {"1": "XS_B"}),
      track("txa", "XS_A", [[0, 0], [10, 0]], 0.2),
      track("txb", "XS_B", [[20, 0], [25, 0]], 0.2),
      track("tref", "CLK_R", [[0, 10], [80, 10]], 0.2)
    );
    A.validate(xsProj);
    tvRules.list.push(makeRule("rd_xs", "relativeDelay", "RDXS", {scope: Q("xsignal", "XS_SIG"), scope2: Q("net", "CLK_R"), minOffset: -1, maxOffset: 1}));
    R.store(xsDoc, xsProj, tvRules);
    const xsDefs = new Map(xsProj.library.map(d => [d.id, d])), comp = R.compiled(xsDoc, {defs: xsDefs, project: xsProj});
    const relV = WaffleTiming.relativeDelayViolations(xsDoc, xsDefs, comp.byType.relativeDelay, comp, {
      project: xsProj, xSignals: [{name: "XS_SIG", from: {ref: "UX1", pin: "1"}, to: {ref: "UX2", pin: "1"}, through: ["RX1"], nets: ["XS_A", "XS_B"]}],
      firstAt: () => ({id: "txa", at: [0, 0]})
    });
    assert.equal(relV.length, 1, "xSignal relativeDelay violation produced");
    assert.deepEqual([...relV[0].violation.subject.nets].sort(), ["XS_A", "XS_B"], "xSignal relativeDelay emits subject.nets");
  }
}));

// ------------------------------------------------------------------ Part 3: Perf & correctness regressions (Array selection, query lookup, waiver churn, netIndex)

test("a waived finding marked beside the drag stays waived, however far its objects lie", () => withClean(() => {
  if (!globalThis.WaffleDRCWaivers) require(appFile("drc-waivers.js"));
  const {project, doc, defs} = makeBoardProject("WaivedDrag", [], {items: [
    {id: "line", kind: "graphic", layer: "Silk", width: .15, points: [[20.1, -1], [20.1, 1]]}, {id: "wide", kind: "pad", layer: "Top", number: "1", net: "N", x: 0, y: 0, w: 40, h: 4, shape: "rect"}, {id: "by", kind: "pad", layer: "Top", number: "2", net: "N", x: 0, y: 9, w: .4, h: .4, shape: "rect"}
  ]}, R.create({clearance: .2}));
  J.touch(project); J.sync(project);
  const host = makeHost({project, doc, defs, selection: new Set(["by"])}), found = startOnline(host, doc).violations.find(v => v.type === "silkToMask");
  assert.deepEqual([found.id, found.otherId, found.otherAt], ["line", "wide", [0, 0]]);
  WaffleDRCWaivers.add(doc, found); V.refresh();
  // (what the canvas is given to draw)
  const waived = () => {
    const M = globalThis.WaffleDRCMarkers; let drawn = [];
    globalThis.WaffleDRCMarkers = {...M, renderFor: (host, d, active, more) => { drawn = more.waived || []; return null; }};
    try { for (const fn of host.renderers) fn(doc); } finally { globalThis.WaffleDRCMarkers = M; }
    return drawn.map(v => [v.type, v.id, v.otherId]);
  };
  assert.deepEqual(waived(), [["silkToMask", "line", "wide"]]);
  const by = doc.items[2], drag = {kind: "move", translation: {affected: [by]}};
  beginDrag(host, drag); by.y = .5; host.emit("move-preview", drag); V.previewDrag({doc});
  assert.deepEqual(waived(), [["silkToMask", "line", "wide"]], "during the drag");
  assert.ok(!V.violations(doc.id).some(v => v.type === "silkToMask"));
}));

test("Array host.selection() works for pre-translation multi-item dragItems and Run DRC on Net", async () => withClean(async () => {
  const r = R.create({clearance: 0.2});
  r.list.push(makeRule("len_arr", "length", "LenArr", {scope: Q("net", "SEL_B"), min: 20, max: 100}));
  const {project, doc, defs} = makeBoardProject("ArraySel", [makePadDef()], {
    items: [track("s1", "SEL_A", [[0, 0], [5, 0]]), track("s2", "SEL_B", [[20, 0], [25, 0]]), track("obs", "OBS", [[20, 5], [25, 5]])]
  }, r);
  J.touch(project); J.sync(project);
  // Editor returns Array from host.selection()!
  const host = makeHost({project, doc, defs, selection: ["s1", "s2"]});
  startOnline(host, doc);
  const picked = O.dragItems({kind: "move", item: doc.items[0]}, doc, ["s1", "s2"]);
  assert.deepEqual(picked.map(i => i.id).sort(), ["s1", "s2"], "dragItems supports Array selection pre-translation");

  beginDrag(host, {kind: "move", item: doc.items[0]});
  doc.items[1].points = [[20, 5.05], [25, 5.05]]; // Move second selected item near obstacle!
  const pv = V.previewDrag({doc});
  assert.ok(pv.violations.some(v => v.type === "clearance" && (v.id === "s2" || v.otherId === "s2")),
    "pre-translation multi-selection drag preview checks s2 from Array host.selection()");
  doc.items[1].points = [[20, 0], [25, 0]]; host.state.drag = null; host.emit("move-end");

  const netRes = await host.act("drc-check-net");
  assert.ok(netRes.nets.includes("SEL_A") && netRes.nets.includes("SEL_B"), "drc-check-net gathers nets from Array host.selection()");
  assert.ok(netRes.violations.some(v => v.type === "length" && v.net === "SEL_B"), "drc-check-net reports violation for Array-selected net");
}));

test("preview uses opts.query without scanning doc.items, reuses field:layer compiled rules, avoids 20k waiver splits, and updates netIndex incrementally", () => withClean(() => {
  const rules = R.create({clearance: 0.2});
  rules.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
  rules.list.push(
    makeRule("w_top", "width", "TopW", {scope: Q("layer", "Top"), min: 0.2}),
    makeRule("dp_r", "diffPairsRouting", "DPR", {scope: Q("diffpair", "DP"), widthMin: 0.15, gapMin: 0.1, gapMax: 0.3, maxUncoupled: 5, layers: {}})
  );
  const items = [
    track("t_dp_p", "DP_P", [[0, 0], [5, 0]], 0.2),
    track("t_dp_n", "DP_N", [[0, 0.4], [5, 0.4]], 0.2),
    track("t_far", "FAR", [[50, 50], [60, 50]], 0.1) // width violation on untouched track
  ];
  const {project, doc, defs} = makeBoardProject("FastPreview", [makePadDef()], {items}, rules);
  J.touch(project); J.sync(project);

  // 1. field:layer rule stays drag-proof & opts.query avoids doc.items scan; netIndex avoids diff-pair filter scan!
  const compiled = R.compiled(doc, {defs, project});
  const netIndex = R.itemNetIndex(doc);
  let compileCalls = 0, queryCalls = 0;
  const origCompiled = R.compiled;
  R.compiled = (...args) => { compileCalls++; return origCompiled(...args); };
  const fakeView = {
    query(d, _defs, box) {
      queryCalls++;
      const b = box;
      return d.items.filter(it => {
        const eb = O.extent(it, d, defs);
        return eb && eb[0] <= b[2] && eb[2] >= b[0] && eb[1] <= b[3] && eb[3] >= b[1];
      });
    }
  };
  try {
    const pv = O.preview(doc, defs, rules, {
      items: [doc.items[0]], pushed: [track("t_dp_p", "DP_P", [[0, 0.2], [5, 0.2]], 0.2)],
      oldBoxes: new Map([["t_dp_p", O.extent(doc.items[0], doc, defs)]])
    }, {project, compiled, netIndex, query: box => fakeView.query(doc, defs, box)});
    assert.equal(compileCalls, 0, "field:layer compiled rules reused across preview (zero recompile)");
    assert.ok(queryCalls >= 1, "opts.query used for preview neighbor lookup");
    assert.ok(pv.violations.some(v => v.type === "diffPairsRouting"), "diff-pair violation evaluated via netIndex without full doc scan");
  } finally { R.compiled = origCompiled; }

  // 2. WaffleDRCView splits waivers ONLY on freshLocal during repeated drag pauses, and updates netIndex incrementally!
  for (let k = 0; k < 25; k++) doc.items.push(track("t_far_" + k, "FAR_" + k, [[50, 50 + k * 2], [60, 50 + k * 2]], 0.1));
  rec(project, doc, doc.items.slice(3));
  const host = makeHost({project, doc, defs, selection: ["t_dp_p"], view: fakeView});
  startOnline(host, doc);
  if (globalThis.WaffleWaivers) {
    WaffleWaivers.waive(project, WaffleDRCFindings.fromDRC({type: "width", id: "t_far", actual: 0.1, required: 0.2}, doc), {doc, holds: "always"});
    J.sync(project); checkNow(doc);
    const splitLengths = [], origWaivers = globalThis.WaffleDRCWaivers;
    globalThis.WaffleDRCWaivers = {...origWaivers, split: (d, list) => { splitLengths.push(list.length); return origWaivers.split(d, list); }};
    try {
      beginDrag(host, {kind: "move", translation: {affected: [doc.items[0]]}});
      doc.items[0].points = [[0, 0.45], [5, 0.45]]; V.previewDrag({doc});
      doc.items[0].points = [[0, 0.48], [5, 0.48]]; V.previewDrag({doc});
      assert.ok(splitLengths.length >= 2 && splitLengths.every(n => n > 0 && n < 10), "waiver split runs only on freshLocal (<10), never on 25+ untouched base findings: " + JSON.stringify(splitLengths));
    } finally { globalThis.WaffleDRCWaivers = origWaivers; }
    doc.items[0].points = [[0, 0], [5, 0]]; host.state.drag = null; host.emit("move-end");
  }

  // 3. WaffleDRCMarkers preserves committed geometry cache across preview === true and supports pushed id wrapper
  const pDef = makePadDef();
  const mDoc = {kind: "pcb", id: "pcb_m_cache", name: "MCache", items: [part("mp1", "d_smd", "U1", 10, 10, {"1": "N1"}), track("mt1", "N2", [[0, 0], [5, 0]])], notes: []};
  const mProj = {library: [pDef], documents: [mDoc]}, mLib = new Map([[pDef.id, pDef]]);
  U.reset(); J.record(mProj);
  const mList = [{type: "clearance", id: "mp1", at: [10, 10]}, {type: "width", id: "mt1", at: [1, 0]}];
  const origPins = A.pins;
  let pinCalls = 0;
  A.pins = (...a) => { pinCalls++; return origPins(...a); };
  try {
    const rCommit = M.visibleList(mDoc, mLib, mList, {rev: 1});
    assert.equal(pinCalls, 1, "committed visibleList resolves part pins once");
    M.visibleList(mDoc, mLib, mList, {rev: 1, preview: true});
    pinCalls = 0;
    const rAfter = M.visibleList(mDoc, mLib, mList, {rev: 1});
    assert.equal(pinCalls, 0, "preview === true did NOT wipe committed geometry cache");
    assert.equal(rAfter[0].shapes[0], rCommit[0].shapes[0], "committed row shape reused after preview === true");
    const pushedRows = M.visibleList(mDoc, mLib, mList, {rev: 1, preview: new Set(["mt1"]), pushed: [track("mt1", "N2", [[0, 9], [5, 9]])]});
    assert.equal(pushedRows[1].shapes[0].points[0][1], 9, "pushed wrapper resolves transient track without Map clone");
  } finally { A.pins = origPins; }

  // 4. updateNetIndex + netSubDocument + single expandNetClosure({withRefs: true})
  const moved = doc.items[2];
  const prevNet = moved.net;
  moved.net = "NEW_NET";
  R.updateNetIndex(netIndex, new Map([[moved.id, {was: {item: {...moved, net: prevNet}}, now: {item: moved}, live: moved}]]));
  assert.ok(!netIndex.itemsByNet.get("FAR"), "old net removed incrementally from itemsByNet");
  assert.ok(netIndex.itemsByNet.get("NEW_NET")?.has(moved), "new net added incrementally to itemsByNet");
  const subDoc = R.netSubDocument(doc, defs, new Set(["NEW_NET"]), {netIndex});
  assert.deepEqual(subDoc.items.map(i => i.id), ["t_far"], "netSubDocument with netIndex gathers only items on target net");
  const closure = R.expandNetClosure(doc, defs, compiled, new Set(["DP_P"]), {project, netIndex, withRefs: true});
  assert.deepEqual([...closure.checkedNets].sort(), ["DP_N", "DP_P"], "withRefs expandNetClosure returns checkedNets + evalNets in one call");
}));

require("../support/async-suite.cjs")(async () => {
  for (const t of asyncTests) {
    await t.fn(); passed++; console.log("ok - " + t.name);
  }
  console.log(passed + " precommit-netwide-drc tests passed");
});
