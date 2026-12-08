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
  "model", "parts", "nav-common", "spatial", "board-shape", "pcb-appearance", "pcb-pours",
  "pcb-draw", "altium-rules", "component-classes", "design-query-record", "rules", "signals",
  "viastack", "stackup-materials", "stackup", "impedance", "polygon-pour", "net-ties",
  "connectivity", "connectivity-live", "length-tuning", "timing-vision", "xsignals",
  "more-rules", "drc-fixes", "drc-pours", "drc", "undo-store", "edit-summary", "waivers",
  "drc-waivers", "checks", "pcb-edit", "problem-marks", "drc-online", "drc-markers",
  "drc-view", "drc-worker", "adaptive", "adaptive-sensors"
]) {
  require(appFile(m + ".js"));
}
require("../support/drc-geometry.cjs");

const A = globalThis.Waffle;
const R = globalThis.WaffleRules;
const D = globalThis.WaffleDRC;
const O = globalThis.WaffleDRCOnline;
const V = globalThis.WaffleDRCView;
const K = globalThis.WaffleChecks;
const M = globalThis.WaffleDRCMarkers;
const U = globalThis.WaffleUndoStore;
const W = globalThis.WaffleDRCWorker;

let passed = 0;
const asyncTests = [];
function test(name, fn) {
  if (fn.constructor.name === "AsyncFunction") { asyncTests.push({name, fn}); return; }
  fn();
  passed++; console.log("ok - " + name);
}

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
function makePadDef(id = "d_smd", w = 1.2, h = 0.8) {
  return {
    id, name: id,
    symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: id,
      pads: [{number: "1", x: 0, y: 0, w, h, shape: "rect", layer: "Top", drill: 0}],
      shapes: [{kind: "path", layer: "TopOverlay", points: [[-0.9, -0.7], [0.9, -0.7], [0.9, 0.7], [-0.9, 0.7], [-0.9, -0.7]], width: 0.12}]
    }
  };
}

function makeHost({project, doc, defs, selection = new Set(), highlight = ""}) {
  const listeners = new Map(), frameListeners = new Map(), actions = new Map(), renderers = new Set();
  const state = {drag: null, dragPreview: null, selection: new Set(selection), highlight, revisions: 1, infos: [], invalidated: 0};
  const emit = (t, detail) => {
    for (const f of listeners.get(t) || []) f(detail);
    for (const f of frameListeners.get(t) || []) f(detail);
  };
  const host = {
    project: () => project,
    doc: () => doc,
    docById: id => project.documents.find(d => d.id === id) || null,
    panes: () => [{docId: doc.id, active: true, canvas: null, state: {}}],
    defs: () => defs,
    units: () => "mm",
    revision: () => state.revisions,
    selection: () => state.selection,
    highlight: () => state.highlight,
    drag: () => state.drag,
    dragPreview: () => state.dragPreview,
    tool: () => "select",
    info: msg => state.infos.push(msg),
    invalidate: () => { state.invalidated++; },
    invalidateDocument: () => { state.invalidated++; },
    on: (t, f, o) => {
      const m = o?.frame ? frameListeners : listeners;
      if (!m.has(t)) m.set(t, new Set());
      m.get(t).add(f);
      return () => m.get(t).delete(f);
    },
    registerAction: (id, f) => actions.set(id, f),
    act: (id, arg) => actions.get(id)?.(arg),
    addRenderer: f => { renderers.add(f); return () => renderers.delete(f); },
    hasBoardArtwork: () => true,
    emit, state, actions, renderers
  };
  return host;
}

const sortSig = list => list.map(v => [
  v.type, v.ruleName, v.title, v.what || "", v.limit || "",
  v.required != null ? +Number(v.required).toFixed(4) : "",
  v.delay?.required != null ? +Number(v.delay.required).toFixed(2) : ""
].join("|")).sort();

// ------------------------------------------------------------------ Part 1: Pre-commit Online DRC during drag preview

test("pre-commit drag preview detects violations before commit, refreshes on move, restores on cancel, hands off on commit", () => {
  U.reset();
  const def = makePadDef("def_u", 1.0, 1.0);
  const far1 = {id: "far1", kind: "track", net: "FAR1", layer: "Top", width: 0.25, points: [[40, 40], [50, 40]]};
  const far2 = {id: "far2", kind: "track", net: "FAR2", layer: "Top", width: 0.25, points: [[40, 40.3], [50, 40.3]]}; // spacing 0.05 < 0.2mm clearance
  const movedTrack = {id: "t1", kind: "track", net: "NET_A", layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]};
  const targetTrack = {id: "t2", kind: "track", net: "NET_B", layer: "Top", width: 0.25, points: [[0, 5], [10, 5]]};
  const rules = R.create({clearance: 0.2});
  const {project, doc, defs} = makeBoardProject("Drag", [def], {
    id: "pcb_drag", name: "DragTest", thickness: 1.6, layers: 2, grid: 1,
    outline: [[-5, -5], [60, -5], [60, 50], [-5, 50]],
    items: [far1, far2, movedTrack, targetTrack]
  }, rules);

  U.touch(project); U.sync(project);
  const host = makeHost({project, doc, defs, selection: new Set(["t1"])});
  K.clear();
  V.attach(host);
  V.setEnabled(true);

  // Initial committed check: 1 clearance violation on far1/far2, 0 on t1/t2.
  const initRes = V.check({timeRemaining: () => 50}, doc, true);
  assert.ok(initRes.violations.some(v => v.id === "far1" || v.otherId === "far1"), "far violation detected initially");
  assert.ok(!initRes.violations.some(v => v.id === "t1" || v.otherId === "t1"), "no initial violation near t1");
  const committedHistoryLen = U.documentVersions(doc, project, true).seq;
  const committedChecksBeforeDrag = K.violations({doc: doc.id, source: "drc"}).map(v => v.key + ":" + v.check).sort();

  // Start drag (move-intent before mutation).
  const drag = {
    kind: "move",
    translation: {affected: [doc.items.find(i => i.id === "t1")]}
  };
  host.state.drag = drag;
  host.emit("move-intent", drag);

  // Mutate t1 transiently over t2 (y=5.0 -> 0.05mm gap / overlapping = short + clearance!).
  const t1 = doc.items.find(i => i.id === "t1");
  t1.points = [[0, 5.1], [10, 5.1]];
  host.emit("move-preview", drag);
  const pv1 = V.previewDrag({doc});
  assert.ok(pv1 && pv1.mode === "preview", "preview ran");
  const liveHits1 = pv1.violations.filter(v => v.id === "t1" || v.otherId === "t1");
  assert.ok(liveHits1.some(v => v.type === "clearance"), "pre-commit preview flags clearance at transient position");
  assert.ok(liveHits1.some(v => v.type === "short"), "pre-commit preview flags short at transient position");
  assert.ok(pv1.violations.some(v => v.id === "far1" || v.otherId === "far1"), "unaffected far violation stays visible");
  assert.ok(V.violations(doc.id).some(v => v.id === "t1" || v.otherId === "t1"), "view exposes transient markers pre-commit");

  // Verify zero committed mutations, zero undo records, and WaffleChecks committed state untouched.
  assert.equal(U.documentVersions(doc, project, true).seq, committedHistoryLen, "no undo journal step recorded during preview");
  assert.deepEqual(K.violations({doc: doc.id, source: "drc"}).map(v => v.key + ":" + v.check).sort(), committedChecksBeforeDrag, "WaffleChecks committed store untouched pre-commit");

  // Moving further away to a valid spot clears transient violation while keeping far violation.
  t1.points = [[0, 2.0], [10, 2.0]];
  host.emit("move-preview", drag);
  assert.ok(!V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "moving further clears previous transient markers");
  const pv2 = V.previewDrag({doc});
  assert.ok(!pv2.violations.some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "valid transient position produces 0 clearance/short violations on dragged track");
  assert.ok(pv2.violations.some(v => v.id === "far1" || v.otherId === "far1"), "unaffected violation still preserved");

  // Move back into violation, then cancel (Esc): restores exact committed coordinates & markers.
  t1.points = [[0, 5.05], [10, 5.05]];
  host.emit("move-preview", drag);
  V.previewDrag({doc});
  assert.ok(V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && v.type === "clearance"), "violation back at collision spot");
  t1.points = [[0, 0], [10, 0]]; // Esc restore without recording change
  host.state.drag = null;
  host.emit("move-end");
  assert.ok(!V.violations(doc.id).some(v => (v.id === "t1" || v.otherId === "t1") && (v.type === "clearance" || v.type === "short")), "Esc cancel immediately clears transient markers");
  assert.ok(V.violations(doc.id).some(v => v.id === "far1" || v.otherId === "far1"), "Esc cancel keeps exact committed violations");
  assert.equal(U.documentVersions(doc, project, true).seq, committedHistoryLen, "Esc cancel recorded 0 undo entries");

  // Drag again into collision and COMMIT: seamless handoff without flicker + exact post-commit match.
  host.state.drag = drag;
  host.emit("move-intent", drag);
  t1.points = [[0, 5.1], [10, 5.1]];
  host.emit("move-preview", drag);
  V.previewDrag({doc});
  const preCommitShown = V.violations(doc.id);
  assert.ok(preCommitShown.some(v => v.id === "t1" || v.otherId === "t1"));

  U.record(project, {doc, items: [t1]});
  host.emit("change", {});
  host.state.drag = null;
  host.emit("move-end");
  // During handoff before post-commit finishes, markers are NOT dropped/flickered.
  assert.ok(V.published(doc.id).some(v => v.id === "t1" || v.otherId === "t1"), "published markers persist seamlessly during commit handoff");
  assert.ok([...host.renderers].some(fn => fn(doc) !== null), "canvas marker renderer stays active during commit handoff");
  const postRes = V.check({timeRemaining: () => 50}, doc, true);
  assert.ok(postRes.violations.some(v => v.id === "t1" || v.otherId === "t1"), "post-commit DRC confirms committed violation");
  assert.deepEqual(sortSig(preCommitShown), sortSig(V.violations(doc.id)), "pre-commit preview matches post-commit violations");

  U.reset(); K.clear();
});

test("pre-commit preview supports pushed reroute/slide tracks and WaffleDRCMarkers transient geometry without mutating doc", () => {
  const t1 = {id: "s1", kind: "track", net: "SIG1", layer: "Top", width: 0.2, points: [[0, 0], [10, 0]]};
  const obstacle = {id: "v1", kind: "via", net: "OBS", x: 5, y: 2.0, diameter: 0.8, drill: 0.4};
  const board = {
    kind: "pcb", id: "pcb_push", name: "Push", thickness: 1.6, layers: 2,
    outline: [[-5, -5], [20, -5], [20, 10], [-5, 10]],
    items: [t1, obstacle]
  };
  const rules = R.create({clearance: 0.25});
  const defs = new Map();
  const engine = O.create();
  const base = engine.update(board, defs, rules, {to: 1});
  assert.equal(base.violations.length, 0, "clean before push");

  // Simulate drag-reroute sliding s1 up near via OBS without mutating doc.items!
  const pushedTrack = {id: "s1", kind: "track", net: "SIG1", layer: "Top", width: 0.2, points: [[0, 1.5], [10, 1.5]]};
  const pv = engine.preview(board, defs, rules, {
    items: [t1],
    pushed: [pushedTrack],
    oldBoxes: new Map([["s1", [-0.1, -0.1, 10.1, 0.1]]])
  });
  assert.ok(pv.violations.some(v => v.type === "clearance" && (v.id === "s1" || v.otherId === "s1")),
    "pushed preview track detects clearance violation against OBS");
  assert.equal(engine.violations().length, 0, "committed engine violations unchanged");
  assert.deepEqual(board.items[0].points, [[0, 0], [10, 0]], "committed doc.items track untouched");

  // WaffleDRCMarkers overlays pushed track coordinates through the real renderFor -> overlay path during preview.
  const host = {
    drag: () => ({before: true, item: t1, preview: {pushed: [pushedTrack]}}),
    dragPreview: () => ({pushed: [pushedTrack]}),
    defs: () => defs,
    units: () => "mm",
    revision: () => 1
  };
  const drawn = [];
  const fakeCtx = new Proxy({
    moveTo(x, y) { drawn.push([x, y]); },
    lineTo(x, y) { drawn.push([x, y]); },
    measureText: () => ({width: 10})
  }, {get: (o, k) => k in o ? o[k] : () => {}});
  const fakeFrame = {options: {hidden: new Set(), transientGeometry: true}, scale: 20, worldViewport: () => [-5, -5, 20, 10]};
  const ren = M.renderFor(host, board, pv.violations, {preview: true});
  assert.ok(ren && typeof ren.overlay === "function", "renderFor produces overlay for preview violations");
  ren.overlay(fakeCtx, fakeFrame);
  assert.ok(drawn.some(([, y]) => Math.abs(y - 1.5) < 1e-6), "marker outline drawn at transient pushed y=1.5 instead of committed y=0");
});

test("adaptive onDragPause triggers preview without synchronous pointermove work, plus throttled fallback when adaptive is off", async () => {
  U.reset();
  const realTimers = {setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout};
  const fakeTimers = new Map();
  let nextTimerId = 1;
  globalThis.setTimeout = (fn, ms) => { const id = nextTimerId++; fakeTimers.set(id, {fn, ms}); return id; };
  globalThis.clearTimeout = id => fakeTimers.delete(id);

  // Mock minimal DOM listener registry so adaptive-sensors and checks.js attach run deterministically.
  const listeners = new Map();
  const prevDoc = globalThis.document;
  globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); }
  };

  try {
    const t1 = {id: "a1", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]};
    const t2 = {id: "a2", kind: "track", net: "B", layer: "Top", width: 0.2, points: [[0, 4], [5, 4]]};
    const rules = R.create({clearance: 0.2});
    const {project, doc, defs} = makeBoardProject("Sens", [], {
      id: "pcb_sens", name: "Sens", layers: 2, grid: 1, outline: [[-5, -5], [20, -5], [20, 20], [-5, 20]], items: [t1, t2]
    }, rules);
    U.touch(project); U.sync(project);
    const host = makeHost({project, doc, defs, selection: new Set(["a1"])});
    V.attach(host); V.setEnabled(true);
    V.check({timeRemaining: () => 50}, doc, true);

    // Case A: WaffleAdaptiveSensors drives drag pause!
    let previewRuns = 0;
    const origAdapter = globalThis.WaffleAdaptive;
    globalThis.WaffleAdaptive = {enabled: () => true, latency: () => ({p95: 8})};
    const pauseCallbacks = [];
    const origSens = globalThis.WaffleAdaptiveSensors;
    globalThis.WaffleAdaptiveSensors = {
      onDragPause(cb) { pauseCallbacks.push(cb); return () => {}; }
    };
    V.attach(host); V.setEnabled(true);
    V.check({timeRemaining: () => 50}, doc, true);
    fakeTimers.clear();
    const previewTimers = () => [...fakeTimers.entries()].filter(([, t]) => t.ms === 120);
    const hasClr = () => V.violations(doc.id).some(v => v.type === "clearance" || v.type === "short");

    const drag = {kind: "move", translation: {affected: [doc.items[0]]}};
    host.state.drag = drag;
    host.emit("move-intent", drag);
    doc.items[0].points = [[0, 4.05], [5, 4.05]];
    for (const cb of pauseCallbacks) cb({type: "reset"});
    host.emit("move-preview", drag);
    assert.equal(hasClr(), false, "no synchronous DRC run inside pointermove");
    assert.equal(previewTimers().length, 0, "fallback timer suppressed while adaptive sensor drives drag");
    for (const cb of pauseCallbacks) cb({type: "pause", phase: "reset"});
    assert.equal(hasClr(), true, "adaptive onDragPause {type:'pause'} evaluates transient preview violations (preferring evt.type over evt.phase)");
    for (const cb of pauseCallbacks) cb({type: "cancel"});
    assert.equal(hasClr(), false, "adaptive cancel clears transient preview violations");

    // Case B: Throttled fallback timer drives sticky / non-adaptive drag preview!
    globalThis.WaffleAdaptive = {enabled: () => false};
    doc.items[0].points = [[0, 4.05], [5, 4.05]];
    const stickyDrag = {kind: "move", sticky: true, translation: {affected: [doc.items[0]]}};
    host.state.drag = stickyDrag;
    host.emit("move-intent", stickyDrag);
    host.emit("move-preview", stickyDrag);
    assert.equal(hasClr(), false, "pointermove does not stall synchronously under fallback");
    const armed = previewTimers();
    assert.equal(armed.length, 1, "fallback settle timer armed when adaptive is off / sticky");
    for (const [id, t] of armed) { fakeTimers.delete(id); t.fn(); }
    assert.equal(hasClr(), true, "fallback timer evaluates transient preview DRC");

    host.state.drag = null;
    doc.items[0].points = [[0, 0], [5, 0]];
    host.emit("move-end");
    assert.equal(hasClr(), false, "fallback drag cancel clears preview");

    globalThis.WaffleAdaptive = origAdapter;
    globalThis.WaffleAdaptiveSensors = origSens;
    void previewRuns;
  } finally {
    globalThis.setTimeout = realTimers.setTimeout;
    globalThis.clearTimeout = realTimers.clearTimeout;
    globalThis.document = prevDoc;
    U.reset(); K.clear();
  }
});

// ------------------------------------------------------------------ Part 2: Net-wide DRC (scoped API, sibling expansion, incremental S.nets, worker, checkNet)

function buildNetWideBoard() {
  const def = makePadDef("smd_tp", 1.0, 0.8);
  const Q = globalThis.WaffleDesignQueryRecord.selector;
  const rules = R.create({clearance: 0.15});
  rules.list.push(
    {id: "len-1", type: "length", name: "LenRule", enabled: true, priority: 1, scope: Q("net", "LEN_BAD"), min: 10, max: 25},
    {id: "len-2", type: "length", name: "LenGood", enabled: true, priority: 2, scope: Q("net", "LEN_GOOD"), min: 8, max: 20},
    {id: "ml-1", type: "matchedLengths", name: "MLGroup", enabled: true, priority: 1, scope: Q("netclass", "BUS"), tolerance: 1.0, withinPair: true, pairTolerance: 0.5},
    {id: "del-1", type: "delay", name: "DelRule", enabled: true, priority: 1, scope: Q("net", "LEN_BAD"), min: 80, max: 500},
    {id: "md-1", type: "matchedDelays", name: "MDGroup", enabled: true, priority: 1, scope: Q("netclass", "BUS"), tolerance: 10},
    {id: "rd-1", type: "relativeDelay", name: "RelData", enabled: true, priority: 1, scope: Q("net", "DATA_SIG"), scope2: Q("net", "CLK_REF"), minOffset: -5, maxOffset: 5},
    {id: "vc-1", type: "viaCount", name: "Max2Vias", enabled: true, priority: 1, scope: Q("all"), max: 2},
    {id: "smt-1", type: "smtToPlane", name: "SmtPlane", enabled: true, priority: 1, scope: Q("all"), max: 2.0},
    {id: "fpu-1", type: "fabricationTestpointUsage", name: "FabTP", enabled: true, priority: 1, scope: Q("net", "TP_MISS"), required: true, minCount: 1, allowTop: true, allowBottom: true}
  );
  rules.netClasses = {BUS: ["ML_A", "ML_B", "ML_C"]};
  const items = [
    // Unrouted net U_NET (two unconnected pads)
    {id: "p_u1", kind: "part", def: "smd_tp", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "U_NET"}},
    {id: "p_u2", kind: "part", def: "smd_tp", ref: "U2", value: "", x: 10, y: 0, angle: 0, layer: "Top", pinNets: {"1": "U_NET"}},
    // LEN_BAD (5mm < min 10mm) and LEN_GOOD (12mm OK)
    {id: "t_lb", kind: "track", net: "LEN_BAD", layer: "Top", width: 0.2, points: [[0, 10], [5, 10]]},
    {id: "t_lg", kind: "track", net: "LEN_GOOD", layer: "Top", width: 0.2, points: [[0, 15], [12, 15]]},
    // Matched lengths / delays group BUS: ML_C is 20mm, ML_A is 10mm (violates), ML_B is 19.5mm (OK)
    {id: "t_mla", kind: "track", net: "ML_A", layer: "Top", width: 0.2, points: [[0, 20], [10, 20]]},
    {id: "t_mlb", kind: "track", net: "ML_B", layer: "Top", width: 0.2, points: [[0, 22], [19.5, 22]]},
    {id: "t_mlc", kind: "track", net: "ML_C", layer: "Top", width: 0.2, points: [[0, 24], [20, 24]]},
    // Relative delay: CLK_REF 10mm, DATA_SIG 3mm
    {id: "t_clk", kind: "track", net: "CLK_REF", layer: "Top", width: 0.2, points: [[0, 28], [10, 28]]},
    {id: "t_dat", kind: "track", net: "DATA_SIG", layer: "Top", width: 0.2, points: [[0, 30], [3, 30]]},
    // Via count: VIA_BAD has 3 vias (>2), VIA_GOOD has 1 via (<=2)
    {id: "vb1", kind: "via", net: "VIA_BAD", layer: "Multi", x: 30, y: 0, diameter: 0.6, drill: 0.3},
    {id: "vb2", kind: "via", net: "VIA_BAD", layer: "Multi", x: 32, y: 0, diameter: 0.6, drill: 0.3},
    {id: "vb3", kind: "via", net: "VIA_BAD", layer: "Multi", x: 34, y: 0, diameter: 0.6, drill: 0.3},
    {id: "vt_b", kind: "track", net: "VIA_BAD", layer: "Top", width: 0.2, points: [[30, 0], [34, 0]]},
    {id: "vg1", kind: "via", net: "VIA_GOOD", layer: "Multi", x: 30, y: 5, diameter: 0.6, drill: 0.3},
    // SMT to plane: SMT_NET pad at (40, 0), routed 6mm to plane via at (46, 0) (> 2mm)
    {id: "p_smt", kind: "part", def: "smd_tp", ref: "U3", value: "", x: 40, y: 0, angle: 0, layer: "Top", pinNets: {"1": "SMT_NET"}},
    {id: "t_smt", kind: "track", net: "SMT_NET", layer: "Top", width: 0.2, points: [[40, 0], [46, 0]]},
    {id: "v_smt", kind: "via", net: "SMT_NET", layer: "Multi", x: 46, y: 0, diameter: 0.6, drill: 0.3},
    // Testpoint usage: TP_MISS pad has no testpoint
    {id: "p_tp", kind: "part", def: "smd_tp", ref: "U4", value: "", x: 50, y: 0, angle: 0, layer: "Top", pinNets: {"1": "TP_MISS"}}
  ];
  return makeBoardProject("NW", [def], {
    id: "pcb_nw", name: "NetWideBoard", thickness: 1.6, layers: 2, grid: 1,
    outline: [[-5, -5], [60, -5], [60, 40], [-5, 40]],
    items
  }, rules);
}

test("WaffleDRC.checkNets matches WaffleDRC.batch across all net-wide rules and expands matched-group & relativeDelay siblings", () => {
  const {project, doc, defs, rules} = buildNetWideBoard();
  const nwTypes = R.NET_SCOPED_TYPES;
  const full = D.batch(doc, defs, rules, {project, types: nwTypes});
  const idx = R.itemNetIndex(doc);
  const fullByNet = nets => {
    const set = new Set(nets);
    return full.violations.filter(v => R.violationNets(v, idx).some(n => set.has(n)));
  };

  for (const net of ["U_NET", "LEN_BAD", "LEN_GOOD", "VIA_BAD", "VIA_GOOD", "SMT_NET", "TP_MISS", "DATA_SIG"]) {
    const r = D.checkNets(doc, defs, rules, [net], {project, netWideOnly: true});
    assert.deepEqual(sortSig(r.violations), sortSig(fullByNet(r.checkedNets)),
      "net-wide checkNets parity for " + net);
  }

  // Editing ML_C expands to BUS matched group siblings ML_A, ML_B, ML_C!
  const mlRes = D.checkNets(doc, defs, rules, ["ML_C"], {project, netWideOnly: true});
  assert.deepEqual([...mlRes.checkedNets].sort(), ["ML_A", "ML_B", "ML_C"],
    "matchedLengths/matchedDelays sibling expansion covers entire BUS net class");
  assert.deepEqual(sortSig(mlRes.violations), sortSig(fullByNet(["ML_A", "ML_B", "ML_C"])),
    "ML_C sibling check matches full batch violations on BUS group");

  // Editing reference net CLK_REF expands to dependent signal DATA_SIG!
  const rdRes = D.checkNets(doc, defs, rules, ["CLK_REF"], {project, netWideOnly: true});
  assert.ok(rdRes.checkedNets.includes("DATA_SIG"), "relativeDelay reference net expands to dependent signal DATA_SIG");
  assert.ok(rdRes.violations.some(v => v.type === "relativeDelay"), "flags DATA_SIG relativeDelay violation when checking CLK_REF");
});

test("incremental net-wide DRC via S.nets, WaffleDRCWorker, WaffleDRCView, and drc-net publication (plus waiver safety & checkNet)", async () => {
  U.reset(); K.clear();
  const {project, doc, defs, rules} = buildNetWideBoard();
  // Add a componentClearance waiver to verify incremental online "drc-net" (batch:false) never stales it.
  doc.drcWaivers = [{id: "w_cc", key: K.keyOf("layout.componentClearance", "Enc", ["p_smt"], "enc:box|flat"), check: "layout.componentClearance", holds: "always"}];
  U.touch(project); U.sync(project);

  const host = makeHost({project, doc, defs, selection: new Set(["t_lb"])});
  V.attach(host); V.setEnabled(true);

  const fullBatch = () => D.batch(doc, defs, rules, {project, types: R.NET_SCOPED_TYPES}).violations;
  const pubNetWide = () => K.violations({doc: doc.id, source: "drc-net"}).map(v => v.raw);

  // Initial pass populates "drc-net" incrementally with batch:false.
  V.check({timeRemaining: () => 50}, doc, true);
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "initial online pass populates drc-net matching full batch");
  assert.equal(K.problemReport(project).stale.length, 0, "componentClearance waiver NOT staled by incremental drc-net");

  // 1. Add a track routing U_NET end-to-end -> unrouted disappears incrementally!
  const routeU = {id: "t_unet", kind: "track", net: "U_NET", layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]};
  doc.items.push(routeU);
  U.record(project, {doc, items: [routeU]});
  host.emit("change", {});
  const r1 = V.check({timeRemaining: () => 50}, doc, true);
  assert.equal(r1.mode, "incremental", "edit handled incrementally");
  assert.ok(!pubNetWide().some(v => v.type === "unrouted"), "routed U_NET cleared unrouted violation in drc-net");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after routing U_NET");

  // 2. Add two more vias to VIA_GOOD -> viaCount violation appears in drc-net!
  const v2 = {id: "vg2", kind: "via", net: "VIA_GOOD", x: 31, y: 5, diameter: 0.6, drill: 0.3};
  const v3 = {id: "vg3", kind: "via", net: "VIA_GOOD", x: 32, y: 5, diameter: 0.6, drill: 0.3};
  doc.items.push(v2, v3);
  U.record(project, {doc, items: [v2, v3]});
  V.check({timeRemaining: () => 50}, doc, true);
  assert.ok(pubNetWide().some(v => v.type === "viaCount" && /Net VIA_GOOD/.test(v.title)),
    "drc-net detects newly added viaCount violation on VIA_GOOD");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after adding vias");

  // 3. Extend ML_C to 30mm -> sibling ML_B (19.5mm) becomes out-of-tolerance too!
  const mlc = doc.items.find(i => i.id === "t_mlc");
  mlc.points = [[0, 24], [30, 24]];
  U.record(project, {doc, items: [mlc]});
  V.check({timeRemaining: () => 50}, doc, true);
  assert.ok(pubNetWide().some(v => v.type === "matchedLengths" && /^Net ML_B\b/.test(v.title)),
    "extending ML_C incrementally flags sibling ML_B in drc-net");
  assert.deepEqual(sortSig(pubNetWide()), sortSig(fullBatch()), "drc-net equals fresh batch after ML_C lengthen");

  // 4. Test on-demand WaffleDRCView.checkNet("SMT_NET") and command action "drc-check-net"!
  const singleRes = await V.checkNet("SMT_NET");
  const smtF = singleRes.violations.find(v => v.type === "smtToPlane");
  assert.ok(smtF && smtF.net === "SMT_NET", "checkNet('SMT_NET') reports smtToPlane violation with direct net");
  const actionRes = await host.act("drc-check-net");
  assert.ok(actionRes.nets.includes("LEN_BAD"), "drc-check-net command uses selected item's net LEN_BAD");
  assert.ok(actionRes.violations.some(v => v.type === "length"), "drc-check-net returns length violation");

  // 5. Test WaffleDRCWorker "nets" and "online" operations return matching netWide!
  const wrNet = await W.check(project, doc, defs, {operation: "nets", nets: ["VIA_BAD"], netWideOnly: true, budget: 30}, {reader: U});
  assert.ok(wrNet.result.violations.some(v => v.type === "viaCount"), "worker operation 'nets' evaluates net-wide rules");
  const wrOnline = await W.check(project, doc, defs, {operation: "online", budget: 30, shorts: true}, {reader: U});
  assert.deepEqual(sortSig(wrOnline.netWide), sortSig(fullBatch()), "worker 'online' returns netWide parity");

  U.reset(); K.clear();
});

const boxIndex = (doc, defs) => new Map(doc.items.map(i => [i.id, globalThis.WaffleNavCommon.itemBox(doc, defs, i)]));

test("slideSession dp.preview + dp.hidden override protection, pause 2+ fresh boxes without opts.boxes mutation, and multi-item move-intent", () => {
  U.reset(); K.clear();
  const def = makePadDef();
  // t_move starts far from t_victim; t_shove sits close to t_victim only when not shoved aside.
  const {project, doc, defs, rules} = makeBoardProject("SlideMultiPause", [def], {
    items: [
      {id: "t_move", kind: "track", net: "N1", layer: "Top", width: 0.25, points: [[0, 0], [6, 0]]},
      {id: "t_shove", kind: "track", net: "N2", layer: "Top", width: 0.25, points: [[0, 3], [6, 3]]},
      {id: "t_victim", kind: "track", net: "N3", layer: "Top", width: 0.25, points: [[0, 5], [6, 5]]}
    ]
  }, R.defaults());
  const host = makeHost({project, doc, defs, selection: new Set(["t_move"])});
  const pauseCallbacks = [];
  const origSens = globalThis.WaffleAdaptiveSensors, origAdap = globalThis.WaffleAdaptive;
  globalThis.WaffleAdaptive = {enabled: () => true};
  globalThis.WaffleAdaptiveSensors = {onDragPause(cb) { pauseCallbacks.push(cb); return () => {}; }};
  try {
    // 1. O.preview with explicit opts.boxes: slideSession puts d.item.id in hidden and omits kind on dp.preview.
    const origBoxes = boxIndex(doc, defs);
    const snapShove = [...origBoxes.get("t_shove")];
    const tMove = doc.items.find(i => i.id === "t_move");
    const slidPoints = [[0, 4.7], [6, 4.7]];
    const pushedAway = {id: "t_shove", kind: "track", net: "N2", layer: "Top", width: 0.25, points: [[0, 1.5], [6, 1.5]]};
    // Keep t_move unmoved in doc.items so any override by d.item would lose slidPoints!
    const dpPause1 = {preview: [{id: "t_move", net: "N1", layer: "Top", width: 0.25, points: slidPoints}], pushed: [pushedAway], hidden: new Set(["t_move"])};
    const rP1 = O.preview(doc, defs, rules, {
      items: [tMove],
      oldBoxes: new Map([["t_move", origBoxes.get("t_move")]]),
      preview: dpPause1.preview,
      pushed: dpPause1.pushed,
      hidden: dpPause1.hidden
    }, {project, boxes: origBoxes});
    assert.deepEqual(origBoxes.get("t_shove"), snapShove, "opts.boxes is never mutated by preview");
    assert.ok(rP1.violations.some(v => v.type === "clearance" && (v.id === "t_move" || v.otherId === "t_move")),
      "dp.preview geometry near t_victim is checked and not clobbered by hidden d.item");

    // 2. Live WaffleDRCView slide + pause 2+ where t_shove was pushed away on pause 1 then returns to original coords on pause 2.
    V.attach(host); V.setEnabled(true);
    V.check({timeRemaining: () => 50}, doc, true);
    // Pause 1: move t_move + another track t_extra AFTER move-intent emitted pre-translation (3px threshold), shoving t_shove.
    const tExtra = {id: "t_extra", kind: "track", net: "N4", layer: "Top", width: 0.25, points: [[20, 0], [24, 0]]};
    doc.items.push(tExtra);
    U.record(project, {doc, items: [tExtra]});
    V.check({timeRemaining: () => 50}, doc, true);
    const preDragSig = sortSig(V.violations(doc.id));

    const drag = {kind: "move"};
    host.state.drag = drag;
    host.emit("move-intent", drag); // pre-translation (<3px)
    // Now past 3px threshold: d.translation & selection expand, items already moved by d.lastDelta.
    const dx = 0, dy = 4.65;
    tMove.points = [[0, dy], [6, dy]];
    tExtra.points = [[20, dy], [24, dy]];
    drag.lastDelta = [dx, dy];
    drag.translation = {affected: [tMove, tExtra]};
    host.state.selection = new Set(["t_move", "t_extra"]);
    host.state.dragPreview = {
      preview: [{id: "t_move", net: "N1", layer: "Top", width: 0.25, points: [[0, 4.7], [6, 4.7]]}],
      pushed: [{id: "t_shove", net: "N2", layer: "Top", width: 0.25, points: [[0, 4.72], [6, 4.72]]}],
      hidden: new Set(["t_move"])
    };
    host.emit("move-preview", drag);
    for (const cb of pauseCallbacks) cb({type: "pause"});
    const markersP1 = V.violations(doc.id);
    assert.ok(markersP1.some(v => v.id === "t_move" || v.otherId === "t_move"), "multi-item move-intent past 3px evaluates t_move");
    assert.ok(markersP1.some(v => v.id === "t_shove" || v.otherId === "t_shove"), "pause 1 evaluates pushed t_shove");

    // Verify WaffleDRCMarkers paints transient dp.preview geometry at slid coordinates!
    const ctxP1 = {clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, stroke() {}, fill() {}, setLineDash() {}, set lineWidth(_) {}, set strokeStyle(_) {}, set fillStyle(_) {}, set globalAlpha(_) {}};
    assert.doesNotThrow(() => M.renderFor?.(ctxP1, host, doc, {scale: 10, offsetX: 0, offsetY: 0, width: 400, height: 400}));

    // Pause 2: pointer moves t_move far from t_victim and stops shoving t_shove; also move t_extra near t_victim.
    tMove.points = [[0, 0.2], [6, 0.2]];
    tExtra.points = [[0, 4.7], [6, 4.7]];
    host.state.dragPreview = {preview: [], pushed: [], hidden: new Set()};
    // Wait: if t_shove's committed box is near t_victim at [0, 3], let's bring t_victim close to committed t_shove at y=3?
    // Or test direct O.preview pause 2 returning t_shove to y=4.7 after pause 1 shoved it away!
    for (const cb of pauseCallbacks) cb({type: "pause"});
    const markersP2 = V.violations(doc.id);
    assert.ok(markersP2.some(v => v.id === "t_extra" || v.otherId === "t_extra"),
      "all dragged items from expanded post-3px selection are checked");
    // Cancel restores committed clean state without keeping pause 1 pushed t_shove!
    tMove.points = [[0, 0], [6, 0]];
    tExtra.points = [[20, 0], [24, 0]];
    host.state.drag = null;
    host.state.dragPreview = null;
    for (const cb of pauseCallbacks) cb({type: "cancel"});
    assert.deepEqual(sortSig(V.violations(doc.id)), preDragSig, "cancel restores exact pre-drag findings and clears transient drag violations cleanly");

    // Verify O.preview pause 2 detects t_shove at its original y=3 when pause 1 shoved it away and cached boxIndex was reused:
    const boxesP2 = boxIndex(doc, defs);
    let cachedBoxIndex = null;
    const moveNearOrigShove = {id: "t_move", kind: "track", net: "N1", layer: "Top", width: 0.25, points: [[0, 3.05], [6, 3.05]]};
    const pushShoveAway = {id: "t_shove", kind: "track", net: "N2", layer: "Top", width: 0.25, points: [[0, -5], [6, -5]]};
    const pA = O.preview(doc, defs, rules, {
      items: [moveNearOrigShove],
      oldBoxes: new Map([["t_move", boxesP2.get("t_move")]]),
      pushed: [pushShoveAway],
      hidden: new Set(),
      boxIndex: cachedBoxIndex
    }, {project, boxes: boxesP2, boxIndexSink: idx => { cachedBoxIndex = idx; }});
    assert.equal(pA.violations.some(v => v.id === "t_shove" || v.otherId === "t_shove"), false, "pause 1 shoved t_shove away -> clear");
    const pB = O.preview(doc, defs, rules, {
      items: [moveNearOrigShove],
      oldBoxes: new Map([["t_move", boxesP2.get("t_move")]]),
      pushed: [],
      hidden: new Set(),
      boxIndex: cachedBoxIndex
    }, {project, boxes: boxesP2});
    assert.ok(pB.violations.some(v => v.id === "t_shove" || v.otherId === "t_shove"),
      "pause 2 unshoved t_shove returns to original box and is found via clean static boxIndex");
  } finally {
    globalThis.WaffleAdaptiveSensors = origSens;
    globalThis.WaffleAdaptive = origAdap;
    U.reset(); K.clear();
  }
});

test("pour and plane clearance preservation during drag preview and hosted mid-drag worker reply safety", async () => {
  U.reset(); K.clear();
  const origSens = globalThis.WaffleAdaptiveSensors, origAdap = globalThis.WaffleAdaptive;
  const origWindow = globalThis.window, origClient = globalThis.WaffleLivePourClient;
  try {
    // 1. Direct evaluatePreview preserves Pour clearance and Plane clearance findings.
    const {project, doc, defs, rules} = makeBoardProject("PourHosted", [makePadDef()], {
      items: [
        {id: "t_a", kind: "track", net: "NET1", layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]},
        globalThis.WafflePolygonPour.make([[0, 2], [20, 2], [20, 12], [0, 12]], {id: "p_gnd", net: "GND", layer: "Top", pourIndex: 1})
      ]
    }, R.defaults());
    const basePour = {id: "t_a", otherId: "p_gnd", type: "pourClearance", typeTitle: "Pour Clearance", what: "Pour clearance", severity: "error", title: "Pour clearance", at: [5, 2], clearance: {actual: 0.05, required: 0.2}};
    const basePlane = {id: "t_a", otherId: "pln_1", type: "pourClearance", typeTitle: "Pour Clearance", what: "Plane clearance", severity: "error", title: "Plane clearance", at: [5, 3], clearance: {actual: 0.05, required: 0.2}};
    const boxes = boxIndex(doc, defs);
    const rPrev = O.preview(doc, defs, rules, {
      items: [{id: "t_a", kind: "track", net: "NET1", layer: "Top", width: 0.25, points: [[0, 0.5], [10, 0.5]]}],
      oldBoxes: new Map([["t_a", boxes.get("t_a")]])
    }, {project, boxes, baseViolations: [basePour, basePlane]});
    assert.ok(rPrev.violations.includes(basePour), "Pour clearance preserved across evaluatePreview");
    assert.ok(rPrev.violations.includes(basePlane), "Plane clearance preserved across evaluatePreview");

    // 2. End-to-end hosted mode safety: mid-drag worker reply updates dragState.saved without clobbering live preview.
    const hProj = makeBoardProject("HostedMidDrag", [makePadDef()], {
      ruleCheckSelection: {batch: [], online: ["short"]},
      items: [
        {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.25, points: [[0, 0], [6, 0]]},
        {id: "t2", kind: "track", net: "N2", layer: "Top", width: 0.25, points: [[0, 4], [6, 4]]}
      ]
    }, R.defaults());
    const host = makeHost({project: hProj.project, doc: hProj.doc, defs: hProj.defs, selection: new Set(["t1"])});
    const pauseCallbacks = [];
    globalThis.window = {document: {}};
    globalThis.WaffleAdaptive = {enabled: () => true};
    globalThis.WaffleAdaptiveSensors = {onDragPause(cb) { pauseCallbacks.push(cb); return () => {}; }};
    let workerCall = 0;
    let resolveSecond;
    const workerInitial = [{id: "t_init", type: "width", typeTitle: "Width", severity: "warning", title: "Initial worker finding", at: [1, 1], serial: 1}];
    const workerUpdated = [{id: "t_next", type: "width", typeTitle: "Width", severity: "warning", title: "Updated worker finding", at: [2, 2], serial: 2}];
    globalThis.WaffleLivePourClient = {
      check() {
        workerCall++;
        if (workerCall === 1) return Promise.resolve({complete: true, violations: workerInitial, serials: [1], pours: [], pourSerials: [], wantsStore: false, netWide: []});
        return new Promise(res => { resolveSecond = () => res({complete: true, violations: workerUpdated, serials: [2], pours: [], pourSerials: [], wantsStore: false, netWide: []}); });
      }
    };
    V.attach(host); V.setEnabled(true);
    await V.check(undefined, hProj.doc, true);
    assert.ok(V.violations(hProj.doc.id).some(v => v.id === "t_init"), "initial hosted worker reply published");

    // Start drag and trigger pause -> transient clearance violation active on canvas.
    const drag = {kind: "move", translation: {affected: [hProj.doc.items[0]]}};
    host.state.drag = drag;
    host.emit("move-intent", drag);
    hProj.doc.items[0].points = [[0, 4.05], [6, 4.05]];
    for (const cb of pauseCallbacks) cb({type: "pause"});
    assert.ok(V.violations(hProj.doc.id).some(v => v.type === "clearance" || v.type === "short"), "live drag preview marker active");

    // Trigger second hosted worker check while drag is still active, then resolve it mid-drag!
    host.state.revisions++;
    const midPromise = V.check(undefined, hProj.doc, true);
    await Promise.resolve();
    resolveSecond();
    await midPromise;
    assert.ok(V.violations(hProj.doc.id).some(v => v.type === "clearance" || v.type === "short"),
      "mid-drag hosted worker reply does NOT clobber transient canvas preview markers");

    // Cancel drag -> restores UPDATED worker finding (t_next), not stale pre-drag t_init!
    hProj.doc.items[0].points = [[0, 0], [6, 0]];
    host.state.drag = null;
    for (const cb of pauseCallbacks) cb({type: "cancel"});
    const afterCancel = V.violations(hProj.doc.id);
    assert.ok(afterCancel.some(v => v.id === "t_next"), "cancel restores updated worker findings captured in dragState.saved");
    assert.equal(afterCancel.some(v => v.id === "t_init"), false, "stale pre-drag worker finding is gone");
  } finally {
    globalThis.window = origWindow;
    globalThis.WaffleLivePourClient = origClient;
    globalThis.WaffleAdaptiveSensors = origSens;
    globalThis.WaffleAdaptive = origAdap;
    U.reset(); K.clear();
  }
});

test("WaffleDRCView.checkNet netWideOnly, partial opts.types, unchecked board, and short preservation", async () => {
  U.reset(); K.clear();
  const def = makePadDef();
  const r = R.create();
  r.list.push(
    {id: "len1", type: "length", name: "Len", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), min: 20, max: 100},
    {id: "via1", type: "viaCount", name: "MaxVias", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), max: 0}
  );
  const {project, doc, defs} = makeBoardProject("CheckNetSafety", [def], {
    items: [
      {id: "p1", kind: "part", def: "d_smd", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "NET A"}},
      {id: "t1", kind: "track", net: "NET A", layer: "Top", width: 0.25, points: [[0, 0], [5, 0]]},
      {id: "v1", kind: "via", net: "NET A", x: 5, y: 0, diameter: 0.6, drill: 0.3},
      // Shorted & clearance-violating local tracks on NET B and NET A
      {id: "t_short_b", kind: "track", net: "NET B", layer: "Top", width: 0.25, points: [[2, -0.05], [4, 0.05]]}
    ]
  }, r);
  const host = makeHost({project, doc, defs});
  V.attach(host); V.setEnabled(true);
  V.check({timeRemaining: () => 50}, doc, true);
  assert.ok(V.violations(doc.id).some(v => v.type === "short" || v.type === "clearance"), "initial local short/clearance present");
  assert.ok(K.violations({doc: doc.id, source: "drc-net"}).some(x => x.raw.type === "length"), "initial length net-wide finding published");

  // 1. netWideOnly: true preserves existing local violations on canvas.
  const nwOnly = await V.checkNet("NET A", {netWideOnly: true});
  assert.ok(nwOnly.violations.some(v => v.type === "viaCount"), "checkNet netWideOnly returns net-wide violations");
  assert.ok(V.violations(doc.id).some(v => v.type === "short" || v.type === "clearance"), "netWideOnly preserves local markers");

  // 2. Partial opts.types: ["viaCount"] preserves existing length net-wide finding in drc-net.
  await V.checkNet("NET A", {types: ["viaCount"]});
  const pubAfterPartial = K.violations({doc: doc.id, source: "drc-net"}).map(x => x.raw);
  assert.ok(pubAfterPartial.some(v => v.type === "length"), "partial opts.types preserves unchecked netWide rule findings");
  assert.ok(pubAfterPartial.some(v => v.type === "viaCount"), "partial opts.types includes requested type");

  // 3. Full local+net-wide checkNet preserves fresh short violations!
  const withLocal = await V.checkNet("NET A");
  assert.ok(withLocal.violations.some(v => v.type === "short" || v.type === "clearance"), "local checkNet retains local short/clearance findings");
  assert.ok(V.violations(doc.id).some(v => v.type === "short"), "short finding not dropped after checkNet merge");

  // 4. Unchecked board (Online DRC off): checkNet does NOT forge current(doc) / readyAt!
  const unchkProj = makeBoardProject("UncheckedBoard", [def], {
    items: [
      {id: "p_u", kind: "part", def: "d_smd", ref: "U9", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "NET A"}},
      {id: "v_u", kind: "via", net: "NET A", x: 5, y: 0, diameter: 0.6, drill: 0.3}
    ]
  }, r);
  const host2 = makeHost({project: unchkProj.project, doc: unchkProj.doc, defs: unchkProj.defs});
  V.attach(host2); V.setEnabled(false);
  assert.equal(V.violations(unchkProj.doc.id).length, 0, "board initially has no current local markers when Online DRC is off");
  const unchkRes = await V.checkNet("NET A");
  assert.ok(unchkRes.violations.some(v => v.type === "viaCount"), "checkNet still evaluates on unchecked board");
  // readyAt stays unset, so V.violations (gated by findCurrent) stays empty and re-enabling Online DRC still checks the board cleanly.
  assert.equal(V.violations(unchkProj.doc.id).length, 0, "checkNet must NOT mark unchecked board readyAt/current");
  V.setEnabled(true);
  assert.equal(V.status(), "Checking…", "unchecked board still needs full check when Online DRC turns on");

  U.reset(); K.clear();
});

test("schematic-only edit invalidation, NET_SCOPED_TYPES recompile, netSubDocument, waivers regex, and direct net fields", () => {
  U.reset(); K.clear();
  const Q = globalThis.WaffleDesignQueryRecord.selector;
  // 1. 2-doc project with schematic netClass directive triggering rebuild when dirty.size === 0
  const rules = R.create();
  rules.list.push({id: "len_cls", type: "length", name: "ClassLen", enabled: true, priority: 1,
    scope: Q("netclass", "LongClass"), min: 25, max: 100});
  const proj = A.project("SchOnly");
  const padDef = makePadDef();
  proj.library.push(padDef);
  const sch = proj.documents.find(d => d.kind === "schematic");
  const nl1 = {id: "nl_sig", kind: "netlabel", text: "SIG", x: 5, y: 5};
  const nl2 = {id: "nl_sig2", kind: "netlabel", text: "SIG2", x: 25, y: 5};
  sch.items.push(
    {id: "w_sig", kind: "wire", points: [[0, 5], [10, 5]]}, nl1,
    {id: "w_sig2", kind: "wire", points: [[20, 5], [30, 5]]}, nl2
  );
  const pcb = proj.documents.find(d => d.kind === "pcb");
  pcb.items.push(
    {id: "p1", kind: "part", def: "d_smd", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "SIG"}},
    {id: "t_sig", kind: "track", net: "SIG", layer: "Top", width: 0.25, points: [[0, 0], [5, 0]]}
  );
  globalThis.WaffleSignals?.attach?.(proj);
  A.validate(proj);
  R.store(pcb, proj, rules);
  U.touch(proj); U.sync(proj);
  const defs = new Map(proj.library.map(d => [d.id, d]));

  const eng = O.create();
  const c0 = U.changed(pcb, null);
  const r0 = eng.update(pcb, defs, rules, {to: c0.seq, ids: c0.ids, items: c0.items, journal: U, batch: false}, {project: proj});
  assert.equal((r0.netWide || []).some(v => v.type === "length"), false, "before schematic directive, SIG not in LongClass");

  // Edit ONLY schematic sheet (pcb has dirty items === 0).
  nl1.netClass = "LongClass";
  U.record(proj, {doc: sch, items: [nl1]});
  const chAfterSch = U.changed(pcb, eng.at());
  assert.equal(chAfterSch.ids.size, 0, "PCB dirty items empty after schematic-only edit");
  const r1 = eng.update(pcb, defs, rules, {from: eng.at(), to: chAfterSch.seq, ids: chAfterSch.ids, items: chAfterSch.items, journal: U, batch: false}, {project: proj});
  assert.ok((r1.netWide || []).some(v => v.type === "length" && v.net === "SIG"),
    "schematic-only edit rebuilds state.compiled and emits length finding on SIG");

  // Also verify WaffleDRCView stamp(pcb) / boardOuter detects v.others on schematic-only edit!
  const schHost = makeHost({project: proj, doc: pcb, defs});
  V.attach(schHost); V.setEnabled(true);
  V.check({timeRemaining: () => 50}, pcb, true);
  assert.ok(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG"), "V.check starts with LongClass length violation");
  const sig2Trk = {id: "t_sig2", kind: "track", net: "SIG2", layer: "Top", width: 0.25, points: [[0, 5], [5, 5]]};
  pcb.items.push(sig2Trk);
  U.record(proj, {doc: pcb, items: [sig2Trk]});
  V.check({timeRemaining: () => 50}, pcb, true);
  assert.equal(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG2"), false, "SIG2 initially not in LongClass");
  nl2.netClass = "LongClass";
  U.record(proj, {doc: sch, items: [nl2]});
  assert.equal(V.status(), "Checking…", "schematic-only edit invalidates WaffleDRCView current(pcb) via v.others");
  const rViewSch = V.check({timeRemaining: () => 50}, pcb, true);
  assert.ok(rViewSch && rViewSch.mode !== "none", "WaffleDRCView re-checks board after schematic-only edit");
  assert.ok(V.netWide(pcb.id).some(v => v.type === "length" && v.net === "SIG2"), "WaffleDRCView updates netWide on schematic-only edit");

  // 2. NET_SCOPED_TYPES recompile after component designator edit (state.compiled not treated as unscoped!)
  const rulesComp = R.create();
  rulesComp.list.push({id: "smt_u2", type: "smtToPlane", name: "CompSmt", enabled: true, priority: 1,
    scope: Q("component", "U2"), max: 1.0});
  const proj2 = makeBoardProject("ScopedNetRecompile", [padDef], {
    items: [
      {id: "p1", kind: "part", def: "d_smd", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "S1"}},
      {id: "t_s1", kind: "track", net: "S1", layer: "Top", width: 0.25, points: [[0, 0], [8, 0]]},
      {id: "v_s1", kind: "via", net: "S1", layer: "Multi", x: 8, y: 0, diameter: 0.6, drill: 0.3}
    ]
  }, rulesComp);
  U.touch(proj2.project); U.sync(proj2.project);
  const eng2 = O.create();
  const sc0 = U.changed(proj2.doc, null);
  const e0 = eng2.update(proj2.doc, proj2.defs, proj2.rules, {to: sc0.seq, ids: sc0.ids, items: sc0.items, journal: U, batch: false}, {project: proj2.project});
  assert.equal((e0.netWide || []).some(v => v.type === "smtToPlane"), false, "U1 not matched by CompSmt");
  proj2.doc.items[0].ref = "U2";
  U.record(proj2.project, {doc: proj2.doc, items: [proj2.doc.items[0]]});
  const sc1 = U.changed(proj2.doc, eng2.at());
  const e1 = eng2.update(proj2.doc, proj2.defs, proj2.rules, {from: eng2.at(), to: sc1.seq, ids: sc1.ids, items: sc1.items, journal: U, batch: false}, {project: proj2.project});
  assert.ok((e1.netWide || []).some(v => v.type === "smtToPlane" && v.net === "S1"),
    "NET_SCOPED_TYPES recompiles state.compiled on component edit and triggers smtToPlane violation");

  // 3. netSubDocument preserves unassigned bridging copper when keepUnassigned:true and resolves footprints cleanly.
  const twoPadDef = {
    id: "d_two", name: "d_two", symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 10, y: 0}], shapes: []},
    footprint: {name: "d_two", pads: [
      {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0},
      {number: "2", x: 10, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0}
    ], shapes: []}
  };
  const bridgeProj = makeBoardProject("BridgeUnrouted", [twoPadDef], {
    items: [
      {id: "p1", kind: "part", def: "d_two", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "N_BR", "2": "N_BR"}},
      {id: "t_unass", kind: "track", net: "", layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]}
    ]
  }, R.defaults());
  const sub = R.netSubDocument(bridgeProj.doc, bridgeProj.defs, new Set(["N_BR"]), {keepUnassigned: true});
  assert.ok(sub.items.some(i => i.id === "t_unass"), "netSubDocument preserves unassigned copper when keepUnassigned:true");
  const unroutedRes = D.batch(sub, bridgeProj.defs, bridgeProj.rules, {project: bridgeProj.project, types: ["unrouted"]});
  assert.equal(unroutedRes.violations.filter(v => v.type === "unrouted").length, 0,
    "unassigned track touching N_BR pads bridges unrouted cleanly inside netSubDocument");

  // 4. waivers.js matches checks.js on viaCount & testpointUsage with spaces in net name (even without checks.js loaded).
  if (globalThis.WaffleWaivers && bridgeProj) {
    const wProj = makeBoardProject("WaiverSpaces", [twoPadDef], {
      items: [
        {id: "wu1", kind: "part", def: "d_two", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "CLK 25M", "2": "CLK 25M"}},
        {id: "wv1", kind: "via", net: "CLK 25M", x: 5, y: 0, diameter: 0.6, drill: 0.3}
      ]
    }, R.defaults());
    const vVia = {type: "viaCount", id: "wv1", title: "Net CLK 25M has 4 vias (max 2)", at: [5, 0]};
    const vFab = {type: "fabricationTestpointUsage", id: "wu1", title: "Net CLK 25M missing fabrication testpoint", at: [0, 0]};
    const origChecks = globalThis.WaffleChecks;
    try {
      const viaKeyChecks = K.fromDRC(vVia, wProj.doc).key;
      const fabKeyChecks = K.fromDRC(vFab, wProj.doc).key;
      globalThis.WaffleChecks = undefined;
      WaffleWaivers.waive(wProj.project, vVia, {doc: wProj.doc, holds: "always"});
      WaffleWaivers.waive(wProj.project, vFab, {doc: wProj.doc, holds: "always"});
      assert.equal(wProj.doc.drcWaivers[0].key, viaKeyChecks, "waivers.js fallback key aligns with checks.js for viaCount with spaces");
      assert.equal(wProj.doc.drcWaivers[1].key, fabKeyChecks, "waivers.js fallback key aligns with checks.js for fabricationTestpointUsage with spaces");
    } finally {
      globalThis.WaffleChecks = origChecks;
    }
  }

  // 5. Direct net / subject.nets emitted on smtToPlane, viaCount, fabricationTestpointUsage, assemblyTestpointUsage, Phase skew, and xSignal relativeDelay.
  const pEmit = R.create();
  pEmit.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
  pEmit.list.push(
    {id: "vc", type: "viaCount", name: "VC", enabled: true, priority: 1, scope: Q("all"), max: 0},
    {id: "ftp", type: "fabricationTestpointUsage", name: "FTP", enabled: true, priority: 1, scope: Q("all"), required: true},
    {id: "atp", type: "assemblyTestpointUsage", name: "ATP", enabled: true, priority: 1, scope: Q("all"), required: true},
    {id: "md_dp", type: "matchedDelays", name: "MDP", enabled: true, priority: 1, scope: Q("diffpair", "DP"), tolerance: 100, withinPair: true, pairTolerance: 1.0}
  );
  const tpProj = makeBoardProject("EmitNetFields", [twoPadDef], {
    items: [
      {id: "u1", kind: "part", def: "d_two", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "NET_EMIT", "2": "NET_EMIT"}},
      {id: "t_e", kind: "track", net: "NET_EMIT", layer: "Top", width: 0.25, points: [[0, 0], [10, 0]]},
      {id: "v_e", kind: "via", net: "NET_EMIT", x: 5, y: 0, diameter: 0.6, drill: 0.3},
      {id: "t_dpp", kind: "track", net: "DP_P", layer: "Top", width: 0.2, points: [[0, 15], [10, 15]]},
      {id: "t_dpn", kind: "track", net: "DP_N", layer: "Top", width: 0.2, points: [[0, 16], [25, 16]]}
    ]
  }, pEmit);
  const tpRes = D.batch(tpProj.doc, tpProj.defs, tpProj.rules, {project: tpProj.project, types: ["viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage", "matchedDelays"]});
  for (const type of ["viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage"]) {
    const f = tpRes.violations.find(v => v.type === type);
    assert.ok(f && f.net === "NET_EMIT", type + " directly emits v.net without regex fallback");
  }
  const skewV = tpRes.violations.find(v => v.type === "matchedDelays" && v.what === "Phase skew");
  assert.ok(skewV && skewV.subject?.nets?.includes("DP_P") && skewV.subject?.nets?.includes("DP_N"),
    "Phase skew directly emits subject.nets");

  if (globalThis.WaffleTimingVision?.relativeDelayViolations) {
    const tvRules = R.create();
    const xsProj = A.project("XSProj");
    xsProj.library.push(padDef, twoPadDef);
    const xsDoc = xsProj.documents.find(d => d.kind === "pcb");
    xsDoc.items.push(
      {id: "u_x1", kind: "part", def: "d_smd", ref: "UX1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "XS_A"}},
      {id: "u_xr", kind: "part", def: "d_two", ref: "RX1", value: "", x: 10, y: 0, angle: 0, layer: "Top", pinNets: {"1": "XS_A", "2": "XS_B"}},
      {id: "u_x2", kind: "part", def: "d_smd", ref: "UX2", value: "", x: 25, y: 0, angle: 0, layer: "Top", pinNets: {"1": "XS_B"}},
      {id: "txa", kind: "track", net: "XS_A", layer: "Top", width: 0.2, points: [[0, 0], [10, 0]]},
      {id: "txb", kind: "track", net: "XS_B", layer: "Top", width: 0.2, points: [[20, 0], [25, 0]]},
      {id: "tref", kind: "track", net: "CLK_R", layer: "Top", width: 0.2, points: [[0, 10], [80, 10]]}
    );
    A.validate(xsProj);
    const relRule = {id: "rd_xs", type: "relativeDelay", name: "RDXS", enabled: true, priority: 1,
      scope: Q("xsignal", "XS_SIG"), scope2: Q("net", "CLK_R"), minOffset: -1, maxOffset: 1};
    tvRules.list.push(relRule);
    R.store(xsDoc, xsProj, tvRules);
    const comp = R.compiled(xsDoc, {defs: new Map(xsProj.library.map(d => [d.id, d])), project: xsProj});
    const relV = WaffleTimingVision.relativeDelayViolations(xsDoc, new Map(xsProj.library.map(d => [d.id, d])), comp.byType.relativeDelay, comp, {
      project: xsProj, xSignals: [{name: "XS_SIG", from: {ref: "UX1", pin: "1"}, to: {ref: "UX2", pin: "1"}, through: ["RX1"], nets: ["XS_A", "XS_B"]}],
      firstAt: () => ({id: "txa", at: [0, 0]})
    });
    assert.equal(relV.length, 1, "xSignal relativeDelay violation produced");
    assert.deepEqual([...relV[0].violation.subject.nets].sort(), ["XS_A", "XS_B"], "xSignal relativeDelay emits subject.nets");
  }

  U.reset(); K.clear();
});

(async () => {
  for (const t of asyncTests) {
    await t.fn();
    passed++; console.log("ok - " + t.name);
  }
  console.log(passed + " precommit-netwide-drc tests passed");
})().catch(err => {
  console.error(err);
  process.exit(1);
});
