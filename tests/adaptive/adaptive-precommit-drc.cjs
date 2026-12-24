"use strict";
// Tests for Speculative Pre-Commit Online DRC on Drag Settle (#239 Section 9):
//   1. WaffleDRCOnline.previewTentative (non-mutating incremental tentative checker)
//   2. WaffleDRCView drag-pause wiring, speculation lifecycle, transient markers,
//      outcome feedback (hit/miss/late), power/enabled gating, zero GC retainers, zero idle CPU.
// Node: node tests/adaptive/adaptive-precommit-drc.cjs
// JSC:  scripts/test-jsc.sh adaptive-precommit-drc
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "project-session", "model", "parts", "nav-common", "spatial", "connectivity", "design-query-record", "design-query-parser", "design-query", "design-query-geometry", "dfa",
  "undo-store", "stackup", "board-edit", "rules", "ipc2152", "via-fence", "drc", "pcb-draw", "pcb-edit", "problem-marks", "drc-markers", "drc-online", "drc-view"
]) {
  require(appFile(m + ".js"));
}
require("../../app/shared/adaptive/adaptive-stats.js");
require("../../app/kernel/runtime/adaptive.js");
require("../../app/shell/workbench/adaptive-sensors.js");

const Online = globalThis.WaffleDRCOnline;
const View = globalThis.WaffleDRCView;
const Rules = globalThis.WaffleRules;
const Markers = globalThis.WaffleDRCMarkers;
const Adaptive = globalThis.WaffleAdaptive;
const Sensors = globalThis.WaffleAdaptiveSensors;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------------------------------------------------------------------------
// Helpers: PCB fixtures, deterministic clock/DOM, mock host & Checks store
// ---------------------------------------------------------------------------
function makePcbFixture() {
  const padDef = {kind: "pad", number: "1", layer: "Top", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect"};
  const defs = new Map([
    ["pkg1", {id: "pkg1", footprint: {pads: [padDef], shapes: []}}]
  ]);
  const doc = {
    kind: "pcb",
    id: "pcb-precommit-1",
    name: "PrecommitBoard",
    outline: [[-20, -20], [40, -20], [40, 20], [-20, 20]],
    items: [
      // Stationary net B track at x=0, y=-5..5 (width 0.4 -> x in [-0.2, 0.2])
      {kind: "track", id: "trk-b", net: "NET_B", width: 0.4, layer: "Top", points: [[0, -5], [0, 5]]},
      // Draggable net A via far away initially at (5, 0) (diameter 0.8 -> radius 0.4)
      {kind: "via", id: "via-a", net: "NET_A", x: 5, y: 0, diameter: 0.8, drill: 0.4},
      // Draggable net A track far away initially at x=10
      {kind: "track", id: "trk-a", net: "NET_A", width: 0.3, layer: "Top", points: [[10, -2], [10, 2]]},
      // Draggable net A part far away initially at (15, 0)
      {kind: "part", id: "part-a", def: "pkg1", ref: "U1", x: 15, y: 0, angle: 0, layer: "Top", pinNets: {"1": "NET_A"}},
      // Unrelated far-away stationary clearance violation (tracks at x=30, 0.05mm gap < 0.2mm)
      {kind: "track", id: "far-1", net: "NET_X", width: 0.2, layer: "Top", points: [[30, 0], [30, 4]]},
      {kind: "track", id: "far-2", net: "NET_Y", width: 0.2, layer: "Top", points: [[30.25, 0], [30.25, 4]]}
    ]
  };
  const rules = Rules.defaults();
  const project = {id: "proj-1", name: "PrecommitProj", documents: [doc], library: [...defs.values()]};
  return {doc, defs, rules, project};
}

function makeFakeClock(startMs = 1000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutFn = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, {id, fn, at: nowMs + Math.max(0, Number(ms) || 0)});
    return id;
  };
  const clearTimeoutFn = id => { timers.delete(id); };
  const advance = dt => {
    const target = nowMs + dt;
    while (true) {
      let next = null;
      for (const rec of timers.values()) {
        if (rec.at <= target && (!next || rec.at < next.at || (rec.at === next.at && rec.id < next.id))) {
          next = rec;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      nowMs = next.at;
      next.fn();
    }
    nowMs = target;
  };
  return {
    now: () => nowMs,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    advance,
    pendingCount: () => timers.size
  };
}

function makeEmitter() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      let list = map.get(type);
      if (!list) map.set(type, list = []);
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = map.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, ev = {}) {
      const list = map.get(type);
      if (!list) return;
      for (const fn of [...list]) fn({type, ...ev});
    }
  };
}

function makeMockHost(fixture) {
  let currentDoc = fixture.doc;
  let currentProject = fixture.project;
  let currentDrag = null;
  let currentTool = "select";
  let rev = 1;
  const canvas = {tagName: "CANVAS"};
  const listeners = new Map();
  const renderers = [];
  const actions = new Map();
  const invalidations = [];

  const host = {
    doc: () => currentDoc,
    docById: id => currentProject.documents.find(d => d.id === id) || null,
    project: () => currentProject,
    defs: () => fixture.defs,
    tool: () => currentTool,
    drag: () => currentDrag,
    revision: () => rev,
    units: () => "mm",
    canvas: () => canvas,
    panes: () => [{canvas, docId: currentDoc?.id}],
    invalidate() { invalidations.push("all"); },
    invalidateDocument(id) { invalidations.push(id); },
    info() {},
    registerAction(id, fn) { actions.set(id, fn); },
    addRenderer(fn) { renderers.push(fn); },
    on(event, fn) {
      let list = listeners.get(event);
      if (!list) listeners.set(event, list = []);
      list.push(fn);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(event, detail) {
      for (const fn of [...(listeners.get(event) || [])]) fn(detail);
    },
    // Test mutators
    _setDoc(d) { currentDoc = d; },
    _setProject(p) { currentProject = p; },
    _setDrag(d) { currentDrag = d; },
    _setTool(t) { currentTool = t; },
    _bumpRev() { rev++; return rev; },
    _renderers: renderers,
    _invalidations: invalidations,
    _actions: actions,
    _canvas: canvas
  };
  return host;
}

function makeMockStorage() {
  const data = new Map();
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: k => { data.delete(k); },
    get length() { return data.size; },
    key: i => [...data.keys()][i] ?? null
  };
}

// ---------------------------------------------------------------------------
// 1. Unit tests for WaffleDRCOnline.previewTentative
// ---------------------------------------------------------------------------
test("1. previewTentative detects clearance violation for dragged via, track, and part pad, and returns 0 when clear", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const via = doc.items.find(i => i.id === "via-a");
  const trk = doc.items.find(i => i.id === "trk-a");
  const part = doc.items.find(i => i.id === "part-a");

  // Clear position: 0 violations (and MUST NOT include unrelated stationary far-1/far-2 violation!)
  const clearRes = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  assert.equal(clearRes.skipped, undefined);
  assert.equal(clearRes.partial, false);
  assert.deepEqual(clearRes.checkedIds, [via.id]);
  assert.equal(clearRes.violations.length, 0, "clear via must produce 0 tentative violations");

  // Move via too close to trk-b (trk-b right edge is 0.2, via radius is 0.4 -> x=0.65 gives 0.05mm gap < 0.2mm)
  via.x = 0.65;
  const viaRes = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  assert.equal(viaRes.partial, false);
  const viaClear = viaRes.violations.find(v => v.type === "clearance");
  assert.ok(viaClear, "expected clearance violation for dragged via");
  assert.equal(viaClear.tentative, true);
  assert.equal(viaClear.severity, "error");
  assert.equal(typeof viaClear.message, "string");
  assert.ok(viaClear.message.length > 0);
  assert.ok(Number.isFinite(viaClear.x) && Number.isFinite(viaClear.y), "violation must have numeric x, y");
  assert.ok(Array.isArray(viaClear.items) && viaClear.items.includes("via-a") && viaClear.items.includes("trk-b"));
  assert.equal(viaRes.violations.some(v => v.id === "far-1" || v.otherId === "far-1"), false, "must not duplicate unrelated stationary violations");
  via.x = 5; // restore clear

  // Move track too close to trk-b (trk-a width 0.3 -> half 0.15; trk-b edge 0.2; x=0.40 gives 0.05mm gap < 0.2mm)
  trk.points = [[0.40, -2], [0.40, 2]];
  const trkRes = Online.previewTentative(doc, defs, rules, new Set([trk.id]), {project, budgetMs: 20});
  const trkClear = trkRes.violations.find(v => v.type === "clearance");
  assert.ok(trkClear, "expected clearance violation for dragged track");
  assert.equal(trkClear.tentative, true);
  assert.equal(trkClear.layer, "Top");
  assert.ok(trkClear.items.includes("trk-a") && trkClear.items.includes("trk-b"));
  trk.points = [[10, -2], [10, 2]]; // restore clear

  // Move part (pad width 1.0 -> half 0.5) too close to trk-b (edge 0.2; x=0.75 gives 0.05mm gap < 0.2mm)
  part.x = 0.75;
  const genIds = function* () { yield part.id; };
  const partRes = Online.previewTentative(doc, defs, rules, genIds(), {project, budgetMs: 20});
  const partClear = partRes.violations.find(v => v.type === "clearance");
  assert.ok(partClear, "expected clearance violation for dragged part pad");
  assert.equal(partClear.tentative, true);
  assert.ok(partClear.items.includes("part-a") && partClear.items.includes("trk-b"));
  part.x = 15; // restore clear

  // Moved back clear -> 0 violations again
  const backRes = Online.previewTentative(doc, defs, rules, [part.id], {project, budgetMs: 20});
  assert.equal(backRes.violations.length, 0);
});

test("2. previewTentative skips safely when changedIds > 64, respects budgetMs, and handles invalid inputs", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const manyIds = Array.from({length: 65}, (_, i) => "item-" + i);
  const tooMany = Online.previewTentative(doc, defs, rules, manyIds, {project});
  assert.equal(tooMany.skipped, true);
  assert.equal(tooMany.reason, "too-many");
  assert.deepEqual(tooMany.violations, []);

  // Empty changedIds skips safely
  const emptyRes = Online.previewTentative(doc, defs, rules, [], {project});
  assert.equal(emptyRes.skipped, true);
  assert.equal(emptyRes.reason, "empty");

  // Non-PCB doc skips safely
  const schRes = Online.previewTentative({kind: "schematic", id: "s1", items: []}, defs, rules, ["a"]);
  assert.equal(schRes.skipped, true);
  assert.equal(schRes.reason, "not-pcb");

  // Tight budgetMs = 0 exits early with partial: true
  const via = doc.items.find(i => i.id === "via-a");
  via.x = 0.65;
  const budgetRes = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 0});
  assert.equal(budgetRes.partial, true);
  assert.deepEqual(budgetRes.violations, []);
});

test("3. previewTentative NEVER mutates committed WaffleDRCOnline.create() engine state, cursor, or doc", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const engine = Online.create();
  const initial = engine.update(doc, defs, rules, {to: 7, project});
  assert.equal(initial.mode, "full");
  const committedCount = engine.violations().length;
  const committedAt = engine.at();
  const committedPending = engine.pending();
  const committedSnapshot = JSON.stringify(engine.violations());
  const via = doc.items.find(i => i.id === "via-a");

  // Simulate live drag moving via into violation (in-place on doc, uncommitted)
  via.x = 0.65;
  const docBefore = JSON.stringify(doc);
  const preview = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  assert.ok(preview.violations.some(v => v.type === "clearance" && v.tentative === true));

  // Verify doc itself was not mutated by previewTentative
  assert.equal(JSON.stringify(doc), docBefore, "previewTentative must not mutate doc");

  // Verify committed engine state, cursor, and violations are completely unchanged
  assert.equal(engine.at(), committedAt, "engine cursor must not change");
  assert.equal(engine.pending(), committedPending, "engine pending must not change");
  assert.equal(engine.violations().length, committedCount, "engine violations count must not change");
  assert.equal(JSON.stringify(engine.violations()), committedSnapshot, "engine violations must not change");

  // Simulate drag cancel (restore via position)
  via.x = 5;
  const afterCancel = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  assert.equal(afterCancel.violations.length, 0);
  assert.equal(engine.at(), committedAt);
  assert.equal(JSON.stringify(engine.violations()), committedSnapshot);
});

// ---------------------------------------------------------------------------
// 2. Integration tests for WaffleDRCView drag-pause speculative preview
// ---------------------------------------------------------------------------
async function withIntegrationEnv(fn) {
  const prevStorage = globalThis.localStorage;
  const prevPower = globalThis.WafflePower;
  const prevChecks = globalThis.WaffleChecks;
  const origRecordOutcome = Adaptive.timing.recordOutcome;
  const origSpeculate = Adaptive.speculate;

  globalThis.localStorage = makeMockStorage();
  Adaptive._resetMemory();
  Adaptive.setTestEnabled(true);
  Sensors._reset();

  const clock = makeFakeClock(1000);
  Adaptive.setClock(clock.now);
  Sensors.setClock(clock);

  let powerIdle = false;
  globalThis.WafflePower = {
    idle: () => powerIdle,
    efficient: () => false,
    onChange: () => () => {}
  };

  const publishedToChecks = [];
  globalThis.WaffleChecks = {
    attach() {},
    publish(docId, source, list, adapter, opts) {
      publishedToChecks.push({docId, source, count: list?.length || 0, opts});
    },
    clear() {},
    fromDRC: (v, docId) => ({...v, docId}),
    scheduler: {
      client() {},
      plan() {},
      cancel() {},
      queue() {},
      pending: () => false,
      running: () => false
    }
  };

  const fixture = makePcbFixture();
  const host = makeMockHost(fixture);
  const domDoc = makeEmitter();
  const domWin = makeEmitter();
  domDoc.hidden = false;
  domDoc.visibilityState = "visible";

  // Capture outcome & speculate telemetry via Adaptive.onChange
  const outcomes = [];
  const offAdaptive = Adaptive.onChange(ev => {
    if (ev?.type === "outcome" && ev.consumer === "precommit-drc") {
      outcomes.push(ev.outcome);
    }
  });

  Sensors.attach(host, {doc: domDoc, win: domWin});
  View.setEnabled(true);
  View.attach(host);

  try {
    await fn({
      fixture,
      host,
      clock,
      domDoc,
      domWin,
      outcomes,
      publishedToChecks,
      setPowerIdle: v => { powerIdle = !!v; }
    });
  } finally {
    offAdaptive();
    View.setEnabled(false);
    Sensors._reset();
    Adaptive.flush();
    Adaptive._resetMemory();
    Adaptive.setClock(null);
    Adaptive.setTestEnabled(null);
    if (prevStorage !== undefined) globalThis.localStorage = prevStorage; else delete globalThis.localStorage;
    if (prevPower !== undefined) globalThis.WafflePower = prevPower; else delete globalThis.WafflePower;
    if (prevChecks !== undefined) globalThis.WaffleChecks = prevChecks; else delete globalThis.WaffleChecks;
    assert.equal(Adaptive.timing.recordOutcome, origRecordOutcome);
    assert.equal(Adaptive.speculate, origSpeculate);
  }
}

test("4. drag pause -> speculate -> preview markers (without polluting WaffleChecks) -> move reset cancels & records miss", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes, publishedToChecks}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const checksCountBefore = publishedToChecks.length;

    // Begin real move drag on PCB canvas
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 100});
    via.x = 0.65; // Move into clearance violation with trk-b
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 1, pointerType: "mouse", clientX: 120, clientY: 100});

    assert.equal(Sensors.activeTimerCount(), 1, "one-shot pause timer should be armed during drag");
    assert.equal(View.precommitPreview(), null, "preview must be null before pause threshold fires");

    // Advance past drag pause threshold (140ms default in sensors)
    clock.advance(150);
    assert.equal(Sensors.activeTimerCount(), 0, "pause timer must be disarmed after firing");

    // Preview violations should now be populated
    const preview = View.precommitPreview();
    assert.ok(Array.isArray(preview) && preview.length > 0, "expected precommit preview violations on drag pause");
    assert.ok(preview.some(v => v.type === "clearance" && v.tentative === true), "expected tentative clearance violation");

    // Verify WaffleChecks (Problems panel) was NOT polluted by precommit preview
    assert.equal(publishedToChecks.length, checksCountBefore, "precommit preview must never overwrite WaffleChecks Problems list");

    // Verify canvas renderer produces a WaffleDRCMarkers overlay for the preview violations
    const renderer = host._renderers[host._renderers.length - 1];
    const overlayResult = renderer(fixture.doc);
    assert.ok(overlayResult && typeof overlayResult.overlay === "function", "renderer should emit WaffleDRCMarkers overlay for precommit preview");

    // Let microtasks drain (simulating normal frame gap between pause and next mouse move)
    await Promise.resolve();

    // User keeps dragging -> sensors emits reset -> cancels speculation, clears preview, records "miss"
    via.x = 0.8;
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 100});
    assert.equal(View.precommitPreview(), null, "reset on move must clear precommit preview immediately");
    assert.deepEqual(outcomes, ["miss"], "moving after pause must record exactly one 'miss'");
    assert.equal(renderer(fixture.doc), null, "renderer must revert cleanly once preview is cleared");

    // Cancel drag cleanly
    domDoc.dispatch("pointercancel", {pointerId: 1});
    host._setDrag(null);
    assert.equal(Sensors.activeTimerCount(), 0, "zero timers after drag cancel");
  });
});

test("5. drag pause -> commit after pause records 'hit' and clears preview; release before pause records 'late'", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");

    // Part A: Pause -> commit ("hit")
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 2, pointerType: "mouse", clientX: 50, clientY: 50});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 2, pointerType: "mouse", clientX: 70, clientY: 50});
    clock.advance(150);
    assert.ok(View.precommitPreview()?.length > 0, "preview active on pause");

    await Promise.resolve();
    clock.advance(30);
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 2, pointerType: "mouse"});
    host._setDrag(null);

    assert.equal(View.precommitPreview(), null, "commit must clear transient preview");
    assert.deepEqual(outcomes, ["hit"], "commit after pause must record 'hit'");
    assert.equal(Sensors.activeTimerCount(), 0);

    // Part B: Release BEFORE pause threshold -> commit ("late")
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 3, pointerType: "mouse", clientX: 50, clientY: 50});
    via.x = 0.62;
    host._setDrag({kind: "move", before: {x: 0.65, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 3, pointerType: "mouse", clientX: 80, clientY: 50});
    clock.advance(40); // less than threshold
    assert.equal(View.precommitPreview(), null, "no preview before pause threshold");
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 3, pointerType: "mouse"});
    host._setDrag(null);

    assert.equal(View.precommitPreview(), null);
    assert.deepEqual(outcomes, ["hit", "late"], "release before pause threshold must record 'late'");
    assert.equal(Sensors.activeTimerCount(), 0);
  });
});

test("6. WafflePower.idle() === true or Online DRC OFF skips speculation completely", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes, setPowerIdle}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");

    // Case A: Power idle
    setPowerIdle(true);
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 4, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 4, pointerType: "mouse", clientX: 30, clientY: 10});
    clock.advance(200);
    assert.equal(View.precommitPreview(), null, "must skip precommit preview when WafflePower.idle() is true");
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 4, pointerType: "mouse"});
    host._setDrag(null);
    assert.deepEqual(outcomes, [], "no outcomes recorded while power idle");
    setPowerIdle(false);

    // Case B: Online DRC OFF
    View.setEnabled(false);
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 5, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 5, pointerType: "mouse", clientX: 40, clientY: 10});
    assert.equal(Sensors.activeTimerCount(), 0, "when Online DRC is OFF, drag pause subscriber is unbound -> zero timers even during drag");
    clock.advance(200);
    assert.equal(View.precommitPreview(), null, "must skip precommit preview when Online DRC is OFF");
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 5, pointerType: "mouse"});
    host._setDrag(null);
    assert.deepEqual(outcomes, [], "no outcomes recorded when Online DRC is OFF");
  });
});

test("7. replace and document events clear precommit preview & doc refs (zero GC retainers) and leave activeTimerCount === 0", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const renderer = host._renderers[host._renderers.length - 1];

    // Trigger pause preview on doc
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 6, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 6, pointerType: "mouse", clientX: 35, clientY: 10});
    clock.advance(150);
    assert.ok(View.precommitPreview()?.length > 0, "preview populated before document switch");

    // Switch document -> must clear precommit preview and doc ref immediately
    const otherDoc = {kind: "schematic", id: "sch-2", name: "Sheet1", items: []};
    host._setDoc(otherDoc);
    host.emit("document");
    assert.equal(View.precommitPreview(), null, "document switch must clear precommitPreview");
    assert.equal(renderer(fixture.doc), null, "old doc must no longer render stale preview markers");

    // Re-trigger on PCB doc, then fire 'replace'
    host._setDoc(fixture.doc);
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 6, pointerType: "mouse"});
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 7, pointerType: "mouse", clientX: 10, clientY: 10});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 7, pointerType: "mouse", clientX: 40, clientY: 10});
    clock.advance(150);
    assert.ok(View.precommitPreview()?.length > 0, "preview populated before project replace");

    const freshDoc = {kind: "pcb", id: "pcb-new", name: "NewBoard", outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]], items: []};
    host._setProject({id: "proj-2", name: "NewProj", documents: [freshDoc], library: []});
    host._setDoc(freshDoc);
    host.emit("replace");
    host._setDrag(null);

    assert.equal(View.precommitPreview(), null, "replace must clear precommitPreview");
    assert.equal(renderer(fixture.doc), null, "replaced doc must not retain or render precommit preview");
    // A late pointerup after replace must NOT record a stale 'hit'
    const outcomesBeforeUp = outcomes.length;
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 7, pointerType: "mouse"});
    assert.equal(outcomes.length, outcomesBeforeUp, "no stale hit recorded after replace");

    Adaptive.flush();
    assert.equal(Sensors.activeTimerCount(), 0, "Sensors activeTimerCount must be 0");
    assert.equal(Adaptive.activeTimerCount(), 0, "Adaptive activeTimerCount must be 0 after flush");
  });
});

test("8. lazy binding on waffle-adaptive-sensors-ready works when sensors load after drc-view attaches", async () => {
  const prevStorage = globalThis.localStorage;
  const prevPower = globalThis.WafflePower;
  const prevChecks = globalThis.WaffleChecks;
  const prevSensors = globalThis.WaffleAdaptiveSensors;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;

  globalThis.localStorage = makeMockStorage();
  Adaptive._resetMemory();
  Adaptive.setTestEnabled(true);
  Sensors._reset();

  const clock = makeFakeClock(2000);
  Adaptive.setClock(clock.now);
  Sensors.setClock(clock);

  const globalEmitter = makeEmitter();
  globalThis.addEventListener = (t, fn) => globalEmitter.addEventListener(t, fn);
  globalThis.removeEventListener = (t, fn) => globalEmitter.removeEventListener(t, fn);
  globalThis.WafflePower = {idle: () => false, efficient: () => false, onChange: () => () => {}};
  globalThis.WaffleChecks = {
    attach() {}, publish() {}, clear() {}, fromDRC: (v, d) => ({...v, docId: d}),
    scheduler: {client() {}, plan() {}, cancel() {}, queue() {}, pending: () => false, running: () => false}
  };

  try {
    const fixture = makePcbFixture();
    const host = makeMockHost(fixture);
    const domDoc = makeEmitter();
    const domWin = makeEmitter();

    // Hide WaffleAdaptiveSensors before attach
    delete globalThis.WaffleAdaptiveSensors;
    View.setEnabled(true);
    View.attach(host);

    // Firing legacy waffle-adaptive-ready must NOT bind sensors prematurely
    globalEmitter.dispatch("waffle-adaptive-ready");

    // Now sensors load and waffle-adaptive-sensors-ready fires
    globalThis.WaffleAdaptiveSensors = prevSensors;
    Sensors.attach(host, {doc: domDoc, win: domWin});
    globalEmitter.dispatch("waffle-adaptive-sensors-ready");

    const via = fixture.doc.items.find(i => i.id === "via-a");
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 9, pointerType: "mouse", clientX: 0, clientY: 0});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 9, pointerType: "mouse", clientX: 25, clientY: 0});
    clock.advance(150);

    assert.ok(View.precommitPreview()?.length > 0, "lazy subscription via waffle-adaptive-sensors-ready must receive drag pause");
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 9, pointerType: "mouse"});
    host._setDrag(null);
    assert.equal(View.precommitPreview(), null);
    assert.equal(Sensors.activeTimerCount(), 0);
  } finally {
    View.setEnabled(false);
    globalThis.WaffleAdaptiveSensors = prevSensors;
    Sensors._reset();
    Adaptive.flush();
    Adaptive._resetMemory();
    Adaptive.setClock(null);
    Adaptive.setTestEnabled(null);
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    if (prevStorage !== undefined) globalThis.localStorage = prevStorage; else delete globalThis.localStorage;
    if (prevPower !== undefined) globalThis.WafflePower = prevPower; else delete globalThis.WafflePower;
    if (prevChecks !== undefined) globalThis.WaffleChecks = prevChecks; else delete globalThis.WaffleChecks;
  }
});

test("9. zero-idle-CPU static check: drc-online.js and drc-view.js introduce zero timers or animation loops", () => {
  const onlineSrc = fs.readFileSync(path.resolve(__dirname, "../../app/packages/drc/drc-online.js"), "utf8");
  const viewSrc = fs.readFileSync(path.resolve(__dirname, "../../app/packages/drc/drc-view.js"), "utf8");
  for (const [name, src] of [["drc-online.js", onlineSrc], ["drc-view.js", viewSrc]]) {
    assert.ok(!/\bsetInterval\b/.test(src), name + " must never use setInterval");
    assert.ok(!/\bsetTimeout\b/.test(src), name + " must never use setTimeout");
    assert.ok(!/\brequestAnimationFrame\b/.test(src), name + " must never use requestAnimationFrame");
  }
});

test("10. previewTentative compiles rules fresh via kit.compile and never shares or mutates committed WaffleRules.compiled() cache", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const U = globalThis.WaffleUndoStore;
  const E = globalThis.WaffleEditSummary;
  assert.ok(U && E, "WaffleUndoStore and WaffleEditSummary must be loaded");

  Rules.store(doc, project, rules);
  U.reset();
  U.touch(project);
  U.sync(project);

  const cursor = E.cursor(doc, {project});
  assert.ok(cursor && cursor.stamp, "expected real edit-summary cursor with stamp");

  const committedCompiled = Rules.compiled(doc, {defs, project});
  assert.equal(Rules.compiled(doc, {defs, project}), committedCompiled, "committed compiled rules should be cached in compiledAt");
  const issuesBefore = committedCompiled.measurementIssues.size;
  const profilesBefore = committedCompiled.profiles.size;

  const via = doc.items.find(i => i.id === "via-a");
  via.x = 0.65;

  const origDrc = Rules.drc;
  const seenCompiled = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => {
    if (dOpts?.compiled) seenCompiled.push(dOpts.compiled);
    return origDrc(subDoc, dDefs, dRules, dOpts);
  };
  try {
    const res = Online.previewTentative(doc, defs, Rules.stored(doc, project), [via.id], {project, budgetMs: 20});
    assert.ok(res.violations.some(v => v.type === "clearance" && v.tentative === true));
  } finally {
    Rules.drc = origDrc;
  }

  assert.ok(seenCompiled.length > 0, "expected previewTentative to pass compiled rules to Rules.drc");
  for (const c of seenCompiled) {
    assert.notEqual(c, committedCompiled, "previewTentative must NEVER reuse the cached committed compiled object");
  }
  assert.equal(Rules.compiled(doc, {defs, project}), committedCompiled, "compiledAt cache entry must remain untouched");
  assert.equal(committedCompiled.measurementIssues.size, issuesBefore, "committed measurementIssues must not be mutated");
  assert.equal(committedCompiled.profiles.size, profilesBefore, "committed profiles must not be mutated");
});

test("11. previewTentative measures nothing against stale pcbDrawing.pours, and does not mutate doc", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const stalePours = [
    {
      id: "pour-stale-1",
      polygon: "poly-1",
      net: "NET_POUR",
      layer: "Top",
      bounds: [2, -5, 8, 5],
      polys: [[[2, -5], [8, -5], [8, 5], [2, 5]]]
    }
  ];
  doc.pcbDrawing = {pours: stalePours};
  const via = doc.items.find(i => i.id === "via-a");
  via.x = 4; // inside stale pour bounds, far from trk-b

  const origDrc = Rules.drc;
  const seenPourCounts = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => {
    // (a type that reads only which layers are poured has them)
    if (Rules.rulesReadingPours([{type: dOpts.types[0]}]).get(dOpts.types[0]) !== "layers") seenPourCounts.push(subDoc.pcbDrawing?.pours?.length ?? -1);
    return origDrc(subDoc, dDefs, dRules, dOpts);
  };
  let res;
  try {
    res = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  } finally {
    Rules.drc = origDrc;
  }

  assert.ok(seenPourCounts.length > 0, "expected Rules.drc to run");
  assert.ok(seenPourCounts.every(n => n === 0), "sub-board passed to Rules.drc must have pcbDrawing.pours stripped to []");
  assert.equal(doc.pcbDrawing.pours.length, 1, "original doc.pcbDrawing.pours must NOT be mutated");
  assert.equal(res.violations.length, 0, "stale pre-drag pour must not trigger false tentative violations");
});

test("12. move-end / Escape cancellation and committed run() clear canvas preview markers and prevent false 'hit'", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const renderer = host._renderers[host._renderers.length - 1];

    // Part A: move-end (Escape / right-click / Undo / resetTools)
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 11, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 11, pointerType: "mouse", clientX: 35, clientY: 10});
    clock.advance(150);
    assert.ok(View.precommitPreview()?.length > 0, "preview populated before Escape/move-end");
    assert.ok(renderer(fixture.doc), "renderer shows preview markers before move-end");
    await Promise.resolve();

    const invBefore = host._invalidations.length;
    host.emit("move-end");
    host._setDrag(null);

    assert.equal(View.precommitPreview(), null, "move-end must immediately clear precommitPreview");
    assert.ok(host._invalidations.length > invBefore, "move-end must trigger canvas redraw to clear markers");
    assert.equal(renderer(fixture.doc), null, "renderer must clear markers after move-end");

    // Late pointerup after Escape/move-end must NOT record a false 'hit'
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 11, pointerType: "mouse"});
    assert.equal(outcomes.includes("hit"), false, "no false 'hit' after move-end cancellation");
    assert.equal(Sensors.activeTimerCount(), 0);

    // Part B: committed run() clears active precommit preview
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 12, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 12, pointerType: "mouse", clientX: 40, clientY: 10});
    clock.advance(150);
    assert.ok(View.precommitPreview()?.length > 0, "preview populated before committed run()");

    host.connections = () => globalThis.WaffleConnectivity.inspect(fixture.doc, fixture.defs, undefined, {project: fixture.project});
    const runInvBefore = host._invalidations.length;
    View.run();
    assert.equal(View.precommitPreview(), null, "committed run() must clear precommitPreview immediately");
    assert.ok(host._invalidations.length > runInvBefore, "committed run() must invalidate canvas");
    domDoc.dispatch("pointercancel", {pointerId: 12});
    host._setDrag(null);
  });
});

test("13. second pause resolving to [] or null redraws canvas to clear prior markers and never records bogus 'hit'", async () => {
  // Wrap globalThis.WaffleAdaptiveSensors briefly to capture drc-view's listener for direct second-pause delivery
  let capturedListener = null;
  globalThis.WaffleAdaptiveSensors = {
    ...Sensors,
    onDragPause(fn, opts) {
      if (opts?.consumer === "precommit-drc") capturedListener = fn;
      return Sensors.onDragPause(fn, opts);
    }
  };
  try {
    await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
      assert.equal(typeof capturedListener, "function", "expected drc-view to register precommit-drc listener");
      const via = fixture.doc.items.find(i => i.id === "via-a");
      const renderer = host._renderers[host._renderers.length - 1];

      // Subcase A: Pause #1 -> [violation], then Pause #2 -> [] (clear position)
      via.x = 0.65;
      host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
      capturedListener({type: "pause", consumer: "precommit-drc", tool: "select", pointerType: "mouse"});
      assert.ok(View.precommitPreview()?.length > 0, "pause #1 should populate violation preview");
      assert.ok(renderer(fixture.doc), "renderer should draw pause #1 markers");
      await Promise.resolve(); // pause #1 handle finishes -> status() === "resolved"

      via.x = 5; // clear position
      const invBeforeEmpty = host._invalidations.length;
      capturedListener({type: "pause", consumer: "precommit-drc", tool: "select", pointerType: "mouse"});
      assert.deepEqual(View.precommitPreview(), [], "pause #2 at clear position should set preview to []");
      assert.ok(host._invalidations.length > invBeforeEmpty, "pause #2 resolving to [] must redraw canvas to clear prior markers");
      assert.equal(renderer(fixture.doc), null, "renderer must clear prior markers when pause #2 resolves to []");
      await Promise.resolve();

      // Subcase B: Pause #1 -> [violation], then Pause #2 -> null (skipped run) -> commit must NOT record bogus 'hit'
      via.x = 0.65;
      capturedListener({type: "pause", consumer: "precommit-drc", tool: "select", pointerType: "mouse"});
      assert.ok(View.precommitPreview()?.length > 0, "pause #1 should populate violation preview again");
      await Promise.resolve();

      const origPreview = Online.previewTentative;
      Online.previewTentative = () => ({violations: [], skipped: true, reason: "test-skip", ms: 0, checkedIds: [], partial: false});
      try {
        via.x = 0.68; // distinct signature
        const invBeforeNull = host._invalidations.length;
        capturedListener({type: "pause", consumer: "precommit-drc", tool: "select", pointerType: "mouse"});
        await Promise.resolve(); // handle resolves with null
        assert.equal(View.precommitPreview(), null, "pause #2 returning null must reset precommitPreview to null");
        assert.ok(host._invalidations.length > invBeforeNull, "pause #2 resolving to null must redraw canvas to clear prior markers");
        assert.equal(renderer(fixture.doc), null, "renderer must clear prior markers when pause #2 resolves to null");
      } finally {
        Online.previewTentative = origPreview;
      }

      const outcomesBeforeCommit = outcomes.length;
      capturedListener({type: "commit", outcome: "hit", consumer: "precommit-drc", tool: "select", pointerType: "mouse", pauseMs: 160, leadMs: 20, thresholdMs: 140});
      assert.equal(outcomes.length, outcomesBeforeCommit, "commit after null-resolved pause must NOT record bogus 'hit'");
      host._setDrag(null);
      assert.equal(Sensors.activeTimerCount(), 0);
    });
  } finally {
    globalThis.WaffleAdaptiveSensors = Sensors;
  }
});

test("14. drag.slide, drag.reroute, >64-item drags, and unloaded WaffleRules skip both pause AND 'late' recording", async () => {
  assert.equal(Online.PREVIEW_MAX_ITEMS, 64, "WaffleDRCOnline must export PREVIEW_MAX_ITEMS");
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
    const trk = fixture.doc.items.find(i => i.id === "trk-a");
    const via = fixture.doc.items.find(i => i.id === "via-a");
    via.x = 0.65;
    trk.points = [[0.40, -2], [0.40, 2]];

    const manyItems = Array.from({length: Online.PREVIEW_MAX_ITEMS + 1}, (_, i) => ({
      kind: "via", id: "bulk-via-" + i, net: "NET_A", x: 0.65, y: i * 0.1, diameter: 0.8, drill: 0.4
    }));

    const ineligibleDrags = [
      ["drag.slide", {kind: "move", before: {x: 10, y: 0}, slide: true, item: trk, translation: {affected: [trk]}}],
      ["drag.reroute", {kind: "move", before: {x: 5, y: 0}, reroute: {move() {}, commit() {}, cancel() {}}, item: via, translation: {affected: [via]}}],
      [">64 items", {kind: "move", before: {x: 0, y: 0}, item: manyItems[0], translation: {affected: manyItems}}]
    ];

    let pid = 20;
    for (const [label, dragObj] of ineligibleDrags) {
      // Test pause skip
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: pid, pointerType: "mouse", clientX: 10, clientY: 10});
      host._setDrag(dragObj);
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: pid, pointerType: "mouse", clientX: 40, clientY: 10});
      clock.advance(150);
      assert.equal(View.precommitPreview(), null, label + " must skip pause preview");
      domDoc.dispatch("pointerup", {target: host._canvas, pointerId: pid, pointerType: "mouse"});
      host._setDrag(null);
      assert.deepEqual(outcomes, [], label + " must not record hit/miss on pause+up");
      pid++;

      // Test early release -> must NOT record 'late'
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: pid, pointerType: "mouse", clientX: 10, clientY: 10});
      host._setDrag(dragObj);
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: pid, pointerType: "mouse", clientX: 45, clientY: 10});
      clock.advance(40);
      domDoc.dispatch("pointerup", {target: host._canvas, pointerId: pid, pointerType: "mouse"});
      host._setDrag(null);
      assert.deepEqual(outcomes, [], label + " must NOT record 'late' on early release");
      pid++;
    }

    // Unloaded WaffleRules must also skip 'late'
    const savedRules = globalThis.WaffleRules;
    try {
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: pid, pointerType: "mouse", clientX: 10, clientY: 10});
      host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: pid, pointerType: "mouse", clientX: 50, clientY: 10});
      clock.advance(40);
      delete globalThis.WaffleRules;
      domDoc.dispatch("pointerup", {target: host._canvas, pointerId: pid, pointerType: "mouse"});
      host._setDrag(null);
      assert.deepEqual(outcomes, [], "unloaded WaffleRules must NOT record 'late'");
    } finally {
      globalThis.WaffleRules = savedRules;
    }
    assert.equal(Sensors.activeTimerCount(), 0);
  });
});

test("15. moved item's stale committed violation is omitted from preview render projection while shown and WaffleChecks stay intact", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, publishedToChecks}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const renderer = host._renderers[host._renderers.length - 1];

    // Place via-a in a committed violation with trk-b (so board has BOTH via-a/trk-b AND far-1/far-2 committed violations)
    via.x = 0.65;
    View.check(null, fixture.doc);
    const committedBefore = View.violations(fixture.doc.id).slice();
    assert.ok(committedBefore.some(v => v.id === "via-a" || v.otherId === "via-a"), "expected committed violation for via-a");
    assert.ok(committedBefore.some(v => v.id === "far-1" || v.otherId === "far-1"), "expected stationary committed violation for far-1");
    const checksCountBefore = publishedToChecks.length;

    let lastRenderedList = null;
    globalThis.WaffleDRCMarkers = {
      ...Markers,
      renderFor(h, d, list, opts) {
        lastRenderedList = list ? list.slice() : null;
        return Markers.renderFor(h, d, list, opts);
      }
    };

    try {
      // Drag via-a to a new still-violating position and pause
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 30, pointerType: "mouse", clientX: 10, clientY: 10});
      via.x = 0.70;
      host._setDrag({kind: "move", before: {x: 0.65, y: 0}, item: via, translation: {affected: [via]}});
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 30, pointerType: "mouse", clientX: 30, clientY: 10});
      clock.advance(150);

      lastRenderedList = null;
      renderer(fixture.doc);
      assert.ok(Array.isArray(lastRenderedList), "expected renderer to call Markers.renderFor");
      // Stationary committed violation stays
      assert.ok(lastRenderedList.some(v => !v.tentative && (v.id === "far-1" || v.otherId === "far-1")),
        "stationary committed violation must remain visible during preview");
      // Tentative violation for moved via-a is shown
      assert.ok(lastRenderedList.some(v => v.tentative === true && (v.id === "via-a" || v.otherId === "via-a")),
        "new tentative violation for via-a must be shown during preview");
      // Stale committed violation for moved via-a is omitted from render projection
      assert.equal(lastRenderedList.some(v => !v.tentative && (v.id === "via-a" || v.otherId === "via-a")), false,
        "stale committed violation for moved item must be omitted from preview render projection");
      // Committed shown list and WaffleChecks are NEVER mutated
      assert.deepEqual(View.violations(fixture.doc.id), committedBefore, "shown violations must stay completely intact");
      assert.equal(publishedToChecks.length, checksCountBefore, "WaffleChecks must stay completely untouched");

      // Move via-a to clear position (x=5) and pause -> stale committed violation for via-a is omitted while far-1 stays
      await Promise.resolve();
      via.x = 5;
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 30, pointerType: "mouse", clientX: 60, clientY: 10});
      clock.advance(150);

      lastRenderedList = null;
      renderer(fixture.doc);
      assert.ok(Array.isArray(lastRenderedList));
      assert.ok(lastRenderedList.some(v => !v.tentative && (v.id === "far-1" || v.otherId === "far-1")),
        "stationary committed violation must remain when moved item is clear");
      assert.equal(lastRenderedList.some(v => v.id === "via-a" || v.otherId === "via-a"), false,
        "stale committed violation for moved item must be omitted when moved item resolves clear");
      assert.deepEqual(View.violations(fixture.doc.id), committedBefore, "shown violations must still be intact");

      // Cancel drag -> committed via-a marker reappears in render projection
      host.emit("move-end");
      host._setDrag(null);
      domDoc.dispatch("pointercancel", {pointerId: 30});
      lastRenderedList = null;
      renderer(fixture.doc);
      assert.ok(lastRenderedList.some(v => !v.tentative && (v.id === "via-a" || v.otherId === "via-a")),
        "committed violation for via-a must return after preview clears");
    } finally {
      globalThis.WaffleDRCMarkers = Markers;
    }
  });
});

test("16. drill-only mounting hole (holeOnly: true, drill: 3) is included in tentative bounding box and reachOf covers DFA/flex/HDI rules", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  // Mounting hole with holeOnly: true, drill: 3 (radius 1.5mm), no w/h/diameter
  const mh = {kind: "pad", id: "mh-1", holeOnly: true, drill: 3, x: 20, y: 0, layer: "Multi"};
  // Via at x=21.8 (drill 0.4 -> radius 0.2mm): center dist 1.8mm, hole edge gap 0.1mm < 0.254mm default holeToHole gap
  const nearVia = {kind: "via", id: "via-near-mh", net: "NET_A", x: 21.8, y: 0, diameter: 0.8, drill: 0.4};
  doc.items.push(mh, nearVia);

  const res = Online.previewTentative(doc, defs, rules, [mh.id], {project, budgetMs: 20});
  assert.ok(res.violations.some(v => v.type === "holeToHole" && v.items.includes("mh-1") && v.items.includes("via-near-mh")),
    "drill-only mounting hole must expand tentative bounding box by drill radius to find holeToHole neighbor");

  // Also verify when w: 0, h: 0 are explicitly set on a drill-only mounting hole
  mh.w = 0;
  mh.h = 0;
  const resZeroWH = Online.previewTentative(doc, defs, rules, [mh.id], {project, budgetMs: 20});
  assert.ok(resZeroWH.violations.some(v => v.type === "holeToHole" && v.items.includes("mh-1") && v.items.includes("via-near-mh")),
    "drill-only mounting hole with w=0, h=0 must also expand tentative bounding box by drill radius");

  // Verify reachOf covers dfaSpacing, bendKeepout, flexVias, hdiVias
  assert.ok(Online.reachOf({list: [{type: "dfaSpacing", enabled: true, defaultGap: 2.5, matrix: [{a: "bga", b: "any", gap: 3.2}]}]}) >= 3.7,
    "reachOf must include dfaSpacing.matrix[].gap");
  assert.ok(Online.reachOf({list: [{type: "dfaSpacing", enabled: true, defaultGap: 2.5, matrix: []}]}) >= 3.0,
    "reachOf must include dfaSpacing.defaultGap");
  assert.ok(Online.reachOf({list: [{type: "bendKeepout", enabled: true, keepout: 2.0}]}) >= 2.5,
    "reachOf must include bendKeepout.keepout");
  assert.ok(Online.reachOf({list: [{type: "flexVias", enabled: true, bendKeepout: 2.8}]}) >= 3.3,
    "reachOf must include flexVias.bendKeepout");
  assert.ok(Online.reachOf({list: [{type: "hdiVias", enabled: true, minStagger: 1.9}]}) >= 2.4,
    "reachOf must include hdiVias.minStagger");
});

test("17. previewTentative expands bounds and skips quick-reject for padStack, custom poly, slotLength, and backdrill", () => {
  require(appFile("viastack.js"));
  const {doc, defs, rules, project} = makePcbFixture();
  const trkB = doc.items.find(i => i.id === "trk-b"); // right edge x=0.2, y in [-5, 5], NET_B

  // Subcase A: Via with larger padStack Top land (nominal diameter 0.6 -> edge 1.6 outside reach 0.9; Top padStack 3.2 -> edge 0.3, gap 0.1 < 0.2)
  const viaStack = {
    kind: "via", id: "via-stack", net: "NET_A", x: 1.9, y: 0, diameter: 0.6, drill: 0.3,
    stackMode: "tmb", padStack: {Top: {diameter: 3.2}, Mid: {diameter: 0.6}, Bottom: {diameter: 0.6}}
  };
  doc.items.push(viaStack);
  const resStackDragged = Online.previewTentative(doc, defs, rules, [viaStack.id], {project, budgetMs: 20});
  assert.ok(resStackDragged.violations.some(v => v.type === "clearance" && v.items.includes("via-stack") && v.items.includes("trk-b")),
    "dragged via with larger padStack land must detect clearance violation");
  const resStackNeighbor = Online.previewTentative(doc, defs, rules, [trkB.id], {project, budgetMs: 20});
  assert.ok(resStackNeighbor.violations.some(v => v.type === "clearance" && v.items.includes("via-stack") && v.items.includes("trk-b")),
    "stationary via with larger padStack land must not be dropped by quick-reject");
  doc.items.pop();

  // Subcase B: Custom poly pad extending far past nominal w/h (w=0.4 -> edge 2.1 outside reach 0.9; poly extends -2.0 -> edge 0.3, gap 0.1 < 0.2)
  const padPoly = {
    kind: "pad", id: "pad-poly", net: "NET_A", layer: "Top", x: 2.3, y: 0, w: 0.4, h: 0.4,
    shape: "custom", poly: [[-2.0, -0.5], [0.2, -0.5], [0.2, 0.5], [-2.0, 0.5]]
  };
  doc.items.push(padPoly);
  const resPolyDragged = Online.previewTentative(doc, defs, rules, [padPoly.id], {project, budgetMs: 20});
  assert.ok(resPolyDragged.violations.some(v => v.type === "clearance" && v.items.includes("pad-poly") && v.items.includes("trk-b")),
    "dragged custom poly pad must detect clearance violation");
  const resPolyNeighbor = Online.previewTentative(doc, defs, rules, [trkB.id], {project, budgetMs: 20});
  assert.ok(resPolyNeighbor.violations.some(v => v.type === "clearance" && v.items.includes("pad-poly") && v.items.includes("trk-b")),
    "stationary custom poly pad must not be dropped by quick-reject");
  doc.items.pop();

  // Subcase C: Slotted pad (w=0.8 -> edge 2.1 outside reach; slotLength=4.0 -> left edge 0.5, next to via hole edge 0.4 -> gap 0.1 < 0.254)
  const padSlot = {kind: "pad", id: "pad-slot", net: "NET_A", layer: "Multi", x: 2.5, y: 0, w: 0.8, h: 0.8, drill: 0.6, slotLength: 4.0, slotAngle: 0};
  const viaHole = {kind: "via", id: "via-hole", net: "NET_A", x: 0.2, y: 0, diameter: 0.8, drill: 0.4};
  doc.items.push(padSlot, viaHole);
  const resSlotDragged = Online.previewTentative(doc, defs, rules, [padSlot.id], {project, budgetMs: 20});
  assert.ok(resSlotDragged.violations.some(v => v.type === "holeToHole" && v.items.includes("pad-slot") && v.items.includes("via-hole")),
    "dragged slotted pad must expand bounds by slotLength to detect holeToHole violation");
  const resSlotNeighbor = Online.previewTentative(doc, defs, rules, [viaHole.id], {project, budgetMs: 20});
  assert.ok(resSlotNeighbor.violations.some(v => v.type === "holeToHole" && v.items.includes("pad-slot") && v.items.includes("via-hole")),
    "stationary slotted pad must not be dropped by quick-reject");
  doc.items.splice(doc.items.length - 2, 2);

  // Subcase D: Backdrill via (nominal diameter 0.6 -> edge 1.6 outside reach 0.9; backdrill diameter 3.2 -> edge 0.3 overlaps trk-b search)
  const viaBd = {
    kind: "via", id: "via-bd", net: "NET_A", x: 1.9, y: 0, diameter: 0.6, drill: 0.3,
    backdrill: {from: "bottom", toLayer: "Top", diameter: 3.2}
  };
  doc.items.push(viaBd);
  const origDrc = Rules.drc;
  const subItemIds = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => {
    subItemIds.push(new Set((subDoc.items || []).map(i => i.id)));
    return origDrc(subDoc, dDefs, dRules, dOpts);
  };
  try {
    Online.previewTentative(doc, defs, rules, [viaBd.id], {project, budgetMs: 20});
    assert.ok(subItemIds.some(s => s.has("via-bd") && s.has("trk-b")),
      "dragged backdrill via must expand tentativeItemBox by backdrill diameter to include trk-b");
    subItemIds.length = 0;
    Online.previewTentative(doc, defs, rules, [trkB.id], {project, budgetMs: 20});
    assert.ok(subItemIds.some(s => s.has("via-bd") && s.has("trk-b")),
      "stationary backdrill via must not be dropped by quick-reject");
  } finally {
    Rules.drc = origDrc;
    doc.items.pop();
  }
});

test("18. partial: true with empty violations treats preview as null (no marker hiding, no 'hit'); partial: true with findings keeps committed markers", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc, outcomes}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const renderer = host._renderers[host._renderers.length - 1];

    // Establish committed violations for both via-a/trk-b and far-1/far-2
    via.x = 0.65;
    View.check(null, fixture.doc);
    assert.ok(View.violations(fixture.doc.id).some(v => v.id === "via-a" || v.otherId === "via-a"));

    let lastRenderedList = null, lastOpts = null;
    globalThis.WaffleDRCMarkers = {
      ...Markers,
      renderFor(h, d, list, opts) {
        lastRenderedList = list ? list.slice() : null;
        lastOpts = opts;
        return Markers.renderFor(h, d, list, opts);
      }
    };
    const origPreview = Online.previewTentative;
    try {
      // Subcase A: partial: true with violations: [] -> must be treated as null
      Online.previewTentative = () => ({violations: [], ms: 21, checkedIds: ["via-a"], partial: true});
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 40, pointerType: "mouse", clientX: 10, clientY: 10});
      via.x = 5;
      host._setDrag({kind: "move", before: {x: 0.65, y: 0}, item: via, translation: {affected: [via]}});
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 40, pointerType: "mouse", clientX: 40, clientY: 10});
      clock.advance(150);

      assert.equal(View.precommitPreview(), null, "partial: true with [] violations must produce null preview");
      lastRenderedList = null; lastOpts = null;
      renderer(fixture.doc);
      assert.ok(lastRenderedList?.some(v => !v.tentative && (v.id === "via-a" || v.otherId === "via-a")),
        "partial: true with [] must NOT hide committed markers for dragged item");
      assert.equal(typeof lastOpts?.publication, "function", "committed fast path must keep publication intact");

      await Promise.resolve();
      domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 40, pointerType: "mouse"});
      host._setDrag(null);
      assert.deepEqual(outcomes, [], "commit after partial-empty timeout must NOT record 'hit'");

      // Subcase B: partial: true with findings -> must keep committed markers (checkedIds === null)
      const partialFinding = {
        type: "clearance", id: "via-a", otherId: "trk-b", at: [0.4, 0],
        message: "Partial clearance", x: 0.4, y: 0, layer: "Top",
        items: ["via-a", "trk-b"], severity: "error", tentative: true
      };
      Online.previewTentative = () => ({violations: [partialFinding], ms: 21, checkedIds: ["via-a"], partial: true});
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 41, pointerType: "mouse", clientX: 10, clientY: 10});
      via.x = 0.70;
      host._setDrag({kind: "move", before: {x: 0.65, y: 0}, item: via, translation: {affected: [via]}});
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 41, pointerType: "mouse", clientX: 45, clientY: 10});
      clock.advance(150);

      assert.equal(View.precommitPreview()?.length, 1, "partial: true with findings should publish those findings");
      lastRenderedList = null;
      renderer(fixture.doc);
      assert.ok(lastRenderedList?.some(v => v.tentative === true && v.id === "via-a"),
        "partial preview finding must be rendered");
      assert.ok(lastRenderedList?.some(v => !v.tentative && (v.id === "via-a" || v.otherId === "via-a")),
        "partial: true with findings must set checkedIds = null so committed markers for unchecked rules stay visible");
      assert.ok(lastRenderedList?.some(v => !v.tentative && (v.id === "far-1" || v.otherId === "far-1")),
        "stationary committed markers must stay visible");

      domDoc.dispatch("pointercancel", {pointerId: 41});
      host._setDrag(null);
    } finally {
      Online.previewTentative = origPreview;
      globalThis.WaffleDRCMarkers = Markers;
    }
  });
});

test("19. move-end firing BEFORE adaptive-sensors (Escape cancel order) records exactly one 'miss' for pending & resolved previews, and none after commit", async () => {
  const prevStorage = globalThis.localStorage;
  const prevPower = globalThis.WafflePower;
  const prevChecks = globalThis.WaffleChecks;
  globalThis.localStorage = makeMockStorage();
  Adaptive._resetMemory();
  Adaptive.setTestEnabled(true);
  Sensors._reset();

  const clock = makeFakeClock(3000);
  Adaptive.setClock(clock.now);
  Sensors.setClock(clock);
  globalThis.WafflePower = {idle: () => false, efficient: () => false, onChange: () => () => {}};
  globalThis.WaffleChecks = {
    attach() {}, publish() {}, clear() {}, fromDRC: (v, d) => ({...v, docId: d}),
    scheduler: {client() {}, plan() {}, cancel() {}, queue() {}, pending: () => false, running: () => false}
  };

  const fixture = makePcbFixture();
  const host = makeMockHost(fixture);
  const domDoc = makeEmitter();
  const domWin = makeEmitter();
  const outcomes = [];
  const offAdaptive = Adaptive.onChange(ev => {
    if (ev?.type === "outcome" && ev.consumer === "precommit-drc") outcomes.push(ev.outcome);
  });

  // Attach View BEFORE Sensors so host.emit("move-end") invokes drc-view FIRST!
  View.setEnabled(true);
  View.attach(host);
  Sensors.attach(host, {doc: domDoc, win: domWin});

  try {
    const via = fixture.doc.items.find(i => i.id === "via-a");

    // Case A: Resolved preview + move-end (Escape) -> exactly one 'miss'
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 50, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 50, pointerType: "mouse", clientX: 35, clientY: 10});
    clock.advance(150);
    await Promise.resolve(); // handle is now resolved
    assert.ok(View.precommitPreview()?.length > 0);

    host.emit("move-end");
    host._setDrag(null);
    assert.equal(View.precommitPreview(), null);
    assert.deepEqual(outcomes, ["miss"], "resolved preview cancelled by move-end before sensors must record exactly one 'miss'");

    // Case B: Pending (in-flight) preview + move-end (Escape) -> exactly one 'miss'
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 51, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.62;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 51, pointerType: "mouse", clientX: 40, clientY: 10});
    clock.advance(150);
    // Do NOT await microtask -> speculate handle is still pending!
    assert.ok(View.precommitPreview()?.length > 0);

    host.emit("move-end");
    host._setDrag(null);
    assert.equal(View.precommitPreview(), null);
    assert.deepEqual(outcomes, ["miss", "miss"], "pending preview cancelled by move-end before sensors must record exactly one 'miss'");

    // Case C: Normal pointerup commit followed by move-end -> 'hit' ONLY, no extra 'miss'
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 52, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = 0.65;
    host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 52, pointerType: "mouse", clientX: 45, clientY: 10});
    clock.advance(150);
    await Promise.resolve();
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 52, pointerType: "mouse"});
    host.emit("move-end");
    host._setDrag(null);
    assert.deepEqual(outcomes, ["miss", "miss", "hit"], "normal pointerup commit followed by move-end must record 'hit' only");
    assert.equal(Sensors.activeTimerCount(), 0);
  } finally {
    offAdaptive();
    View.setEnabled(false);
    Sensors._reset();
    Adaptive.flush();
    Adaptive._resetMemory();
    Adaptive.setClock(null);
    Adaptive.setTestEnabled(null);
    if (prevStorage !== undefined) globalThis.localStorage = prevStorage; else delete globalThis.localStorage;
    if (prevPower !== undefined) globalThis.WafflePower = prevPower; else delete globalThis.WafflePower;
    if (prevChecks !== undefined) globalThis.WaffleChecks = prevChecks; else delete globalThis.WaffleChecks;
  }
});

test("20. unrelated dragged item (filtered.length === rawBase.length) keeps publication non-null when preview is empty", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    const renderer = host._renderers[host._renderers.length - 1];

    // via-a is at clear x=5, so only far-1/far-2 has a committed violation
    View.check(null, fixture.doc);
    const committed = View.violations(fixture.doc.id);
    assert.ok(committed.some(v => v.id === "far-1" || v.otherId === "far-1"), "expected stationary committed violation");
    assert.equal(committed.some(v => v.id === "via-a" || v.otherId === "via-a"), false, "via-a should have no committed violation");

    let capturedList = null, capturedOpts = null;
    globalThis.WaffleDRCMarkers = {
      ...Markers,
      renderFor(h, d, list, opts) {
        capturedList = list;
        capturedOpts = opts;
        return Markers.renderFor(h, d, list, opts);
      }
    };
    try {
      domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 60, pointerType: "mouse", clientX: 10, clientY: 10});
      via.x = 6; // still clear
      host._setDrag({kind: "move", before: {x: 5, y: 0}, item: via, translation: {affected: [via]}});
      domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 60, pointerType: "mouse", clientX: 35, clientY: 10});
      clock.advance(150);

      assert.deepEqual(View.precommitPreview(), [], "expected empty active preview for clear dragged item");
      capturedList = null; capturedOpts = null;
      renderer(fixture.doc);
      assert.ok(Array.isArray(capturedList) && capturedList.some(v => v.id === "far-1" || v.otherId === "far-1"),
        "stationary committed violation must render");
      assert.equal(typeof capturedOpts?.publication, "function",
        "publication must stay non-null when preview is empty and 0 committed violations were filtered");

      domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 60, pointerType: "mouse"});
      host._setDrag(null);
    } finally {
      globalThis.WaffleDRCMarkers = Markers;
    }
  });
});

// Without a router session, and with one that has no track to take along (every drag of a part or a via has one).
for (const reroute of [null, {state: {connections: 0, rigid: 0, buses: 0}}])
test("21. the preview shows the board after the drop: what follows the drag is in it, and the board is left as it is" + (reroute ? " (router session)" : ""), async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc}) => {
    const {doc, project, defs, rules} = fixture, via = doc.items.find(i => i.id === "via-a"), B = globalThis.WaffleBoardEdit;
    // A teardrop that goes when its via leaves the track, a foreign track in the hand that lands where it was, and a
    // dimension on copper that follows the via across trk-b.
    const foreign = {kind: "track", id: "trk-c", net: "NET_C", width: 0.1, layer: "Top", points: [[5.4, 3.35], [5.4, 6]]};
    const dimension = {...globalThis.WafflePCBDraw.dimensionItem("aligned", [[0, 0], [9, 4]], {offset: 3, refs: [{id: "via-a"}, {id: "part-a", local: [0, 0]}]}), id: "dim", layer: "Top"};
    doc.items.push(foreign, dimension, {kind: "track", id: "trk-via", net: "NET_A", width: 0.1, layer: "Top", points: [[5, 0], [8, 0]]},
      {kind: "graphic", teardrop: true, id: "drop", net: "NET_A", layer: "Top", shape: "polygon", fill: true, width: 0, teardropTrack: "trk-via", teardropAnchor: "via-a", points: [[5.2, 0.35], [6, 0.05], [6, -0.05], [5.2, -0.35]]});
    B.followDimensions(project, [{doc}]);
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 70, pointerType: "mouse", clientX: 10, clientY: 10});
    via.x = -3; foreign.points = [[5.4, 0.35], [5.4, 3]];
    const drag = {kind: "move", before: {}, reroute, translation: {affected: [via, foreign]}};
    host._setDrag(drag);
    host.emit("move-preview", drag);
    const held = JSON.stringify(project), live = JSON.stringify(doc);
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 70, pointerType: "mouse", clientX: 35, clientY: 10});
    clock.advance(150);
    const pairs = (list, ids) => [...new Set(list.filter(v => ids.has(v.id) || ids.has(v.otherId)).map(v => [v.type, ...[v.id, v.otherId].sort()].join(" ")))].sort();
    const preview = reroute ? View.violations(doc.id) : View.precommitPreview();
    assert.deepEqual([JSON.stringify(project), JSON.stringify(doc)], [held, live], "the preview changes nothing");
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 70, pointerType: "mouse"});
    host._setDrag(null);
    const ids = new Set(["via-a", "trk-c", "dim", "drop"]), before = pairs(Rules.drc(doc, defs, rules, {project}).violations, ids);
    B.settle(doc, project, defs, {touched: [via, foreign]});
    const after = pairs(Rules.drc(doc, defs, rules, {project}).violations, ids);
    assert.ok(before.some(p => p.includes("drop")) && !after.some(p => p.includes("drop")) && after.some(p => p.includes("dim")), "the case tells the two boards apart");
    assert.deepEqual(pairs(preview, ids), after, "the violations of the board after the drop");
  });
});

// The rules find "near U77" on the board itself, also when the board after the drop is another one.
test("22. a rule scoped by a distance holds in the preview when something follows the drag", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, domDoc}) => {
    const {doc, project, defs} = fixture, via = doc.items.find(i => i.id === "via-a"), B = globalThis.WaffleBoardEdit, U = globalThis.WaffleUndoStore;
    const Q = globalThis.WaffleDesignQuery, record = globalThis.WaffleDesignQueryRecord;
    doc.items.push({kind: "part", id: "anchor", def: "pkg1", ref: "U77", x: -3, y: 4, angle: 0, layer: "Top", pinNets: {}},
      {kind: "track", id: "trk-c", net: "NET_C", width: 0.1, layer: "Top", points: [[-4, 1], [-2, 1]]}, {kind: "track", id: "trk-via", net: "NET_A", width: 0.1, layer: "Top", points: [[5, 0], [8, 0]]},
      {kind: "graphic", teardrop: true, id: "drop", net: "NET_A", layer: "Top", shape: "polygon", fill: true, width: 0, teardropTrack: "trk-via", teardropAnchor: "via-a", points: [[5.2, 0.35], [6, 0.05], [6, -0.05], [5.2, -0.35]]});
    const rules = Rules.kit.migrate(fixture.rules), base = rules.list.find(q => q.type === "clearance" && record.isAll(q.scope));
    base.priority = 20;
    rules.list.push({...base, id: "near", name: "Near U77", priority: 1, gap: 1.5, scope: Q.bind("object near U77 within 5 mm", Q.context(project, doc)).record, scope2: record.selector("all")});
    Rules.store(doc, project, rules);
    U.reset(); U.mark(project); U.record(project);
    domDoc.dispatch("pointerdown", {target: host._canvas, button: 0, pointerId: 71, pointerType: "mouse", clientX: 10, clientY: 10});
    const drag = {kind: "move", before: U.mark(project), translation: {affected: [via]}};
    via.x = -3;
    host._setDrag(drag);
    host.emit("move-preview", drag);
    domDoc.dispatch("pointermove", {target: host._canvas, buttons: 1, pointerId: 71, pointerType: "mouse", clientX: 35, clientY: 10});
    clock.advance(150);
    const near = list => list.filter(v => (v.ruleId ?? v.rule) === "near" && [v.id, v.otherId].includes("via-a")).map(v => [v.id, v.otherId].sort().join(" "));
    const preview = near(View.precommitPreview());
    domDoc.dispatch("pointerup", {target: host._canvas, pointerId: 71, pointerType: "mouse"});
    host._setDrag(null);
    const made = B.settle(doc, project, defs, {touched: [via]});
    U.record(project, {doc, items: [via, ...made.followed]});
    assert.deepEqual(made.teardrops, ["drop"], "a teardrop goes with the drop");
    assert.deepEqual(near(Rules.drc(doc, defs, rules, {project}).violations), ["trk-c via-a"]);
    assert.deepEqual(preview, ["trk-c via-a"], "the preview shows what the check after the drop finds");
  });
});

// Current Capacity and Return Path Vias read which layers are poured, not where that copper lies.
test("23. a dragged track over its current limit, and a via with no return path, are reported as the full check reports them", () => {
  const {doc, defs, project} = makePcbFixture(), all = {languageVersion: 1, source: "object"};
  const rules = Rules.kit.migrate(Rules.defaults());
  rules.list = [{id: "amps", name: "amps", type: "currentCapacity", enabled: true, priority: 1, scope: all, current: 5, maxRise: 10, method: "ipc2152", source: "rule", checkVias: true, checkPads: true, plating: 25},
    {id: "return", name: "return", type: "returnPathVia", enabled: true, priority: 1, scope: all, scope2: globalThis.WaffleDesignQueryRecord.selector("net", "GND"), distance: 1}];
  doc.stackup = globalThis.WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  doc.items = [{kind: "track", id: "top", net: "A", width: .2, layer: "Top", points: [[5, 15], [15, 15]]}, {kind: "track", id: "inner", net: "A", width: .2, layer: "Inner 2", points: [[15, 15], [25, 15]]},
    {kind: "via", id: "via", net: "A", x: 15, y: 15, diameter: .6, drill: .3}, {kind: "via", id: "far", net: "GND", x: 35, y: -15, diameter: .6, drill: .3}];
  const found = list => list.filter(v => ["top", "via"].includes(v.id)).map(v => [v.type, v.id, v.actual, v.required, v.detail]).sort();
  const compare = () => {
    const preview = found(Online.previewTentative(doc, defs, rules, ["top", "via"], {project, budgetMs: 5000}).violations);
    assert.deepEqual(preview, found(Rules.drc(doc, defs, rules, {project}).violations));
    return preview.map(v => v[0] + " " + v[1]);
  };
  assert.deepEqual(compare(), ["currentCapacity top", "currentCapacity via", "returnPathVia via"]);
  doc.pcbDrawing = {pours: [{layer: "Inner 1", net: "GND", bounds: [-20, -20, 40, 20], count: 1}]};
  assert.deepEqual(compare(), ["currentCapacity top", "currentCapacity via"], "the poured layer between them is the reference of both");
});

async function main() {
  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log("ok   " + name);
    } catch (e) {
      console.error("FAIL " + name);
      throw e;
    }
  }
  console.log("adaptive-precommit-drc: " + passed + " tests passed");
}
require("../support/async-suite.cjs")(main);
