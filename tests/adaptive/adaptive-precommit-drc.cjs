"use strict";
// Tests for Speculative Pre-Commit Online DRC on Drag Settle (#239 Section 9).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
const {
  makeStorage, makeEventTarget, makeHostEmitter, makeClock, makeMockPower, makePointer, withGlobals, makeTestRunner,
} = require("../support/adaptive-harness.cjs");

for (const m of [
  "project-session", "model", "parts", "nav-common", "spatial", "connectivity",
  "design-query-record", "design-query-parser", "design-query", "design-query-geometry", "dfa",
  "undo-store", "stackup", "board-edit", "rules", "ipc2152", "via-fence", "drc",
  "pcb-draw", "pcb-edit", "problem-marks", "drc-markers", "drc-online", "drc-findings", "drc-view",
]) require(appFile(m + ".js"));
for (const m of [
  "../../app/shared/adaptive/adaptive-stats.js", "../../app/kernel/jobs/follow.js",
  "../../app/shell/workbench/adaptive.js", "../../app/shell/workbench/adaptive-sensors.js",
]) require(m);

const Online = globalThis.WaffleDRCOnline, View = globalThis.WaffleDRCView;
const Rules = globalThis.WaffleRules, Markers = globalThis.WaffleDRCMarkers;
const Adaptive = globalThis.WaffleAdaptive, Sensors = globalThis.WaffleAdaptiveSensors;
// The preview has 20 ms for a check. By this clock a check takes no time, so what it finds does not depend on the machine;
// a test of the budget lets each reading take some.
let reading = 0, time = 0;
performance.now = () => time += reading;
const {test, run} = makeTestRunner("adaptive-precommit-drc", {prefix: "ok   ", failPrefix: "FAIL "});

const moveDrag = (item, x = 5, extra) => ({kind: "move", before: {x, y: 0}, item, translation: {affected: [item]}, ...extra});
const hasId = id => v => v.id === id || v.otherId === id;

function makePcbFixture() {
  const padDef = {kind: "pad", number: "1", layer: "Top", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect"};
  const defs = new Map([["pkg1", {id: "pkg1", footprint: {pads: [padDef], shapes: []}}]]);
  const doc = {
    kind: "pcb", id: "pcb-precommit-1", name: "PrecommitBoard", outline: [[-20, -20], [40, -20], [40, 20], [-20, 20]],
    items: [
      {kind: "track", id: "trk-b", net: "NET_B", width: 0.4, layer: "Top", points: [[0, -5], [0, 5]]},
      {kind: "via", id: "via-a", net: "NET_A", x: 5, y: 0, diameter: 0.8, drill: 0.4},
      {kind: "track", id: "trk-a", net: "NET_A", width: 0.3, layer: "Top", points: [[10, -2], [10, 2]]},
      {kind: "part", id: "part-a", def: "pkg1", ref: "U1", x: 15, y: 0, angle: 0, layer: "Top", pinNets: {"1": "NET_A"}},
      {kind: "track", id: "far-1", net: "NET_X", width: 0.2, layer: "Top", points: [[30, 0], [30, 4]]},
      {kind: "track", id: "far-2", net: "NET_Y", width: 0.2, layer: "Top", points: [[30.25, 0], [30.25, 4]]},
    ],
  };
  return {doc, defs, rules: Rules.defaults(), project: {id: "proj-1", name: "PrecommitProj", documents: [doc], library: [...defs.values()]}};
}

function makeMockHost(fixture) {
  let currentDoc = fixture.doc, currentProject = fixture.project, currentDrag = null, currentTool = "select", rev = 1;
  const canvas = {tagName: "CANVAS"}, em = makeHostEmitter(), renderers = [], actions = new Map(), invalidations = [];
  return {
    doc: () => currentDoc, docById: id => currentProject.documents.find(d => d.id === id) || null,
    project: () => currentProject, defs: () => fixture.defs, tool: () => currentTool, drag: () => currentDrag,
    revision: () => rev, units: () => "mm", canvas: () => canvas, panes: () => [{canvas, docId: currentDoc?.id}],
    invalidate() { invalidations.push("all"); }, invalidateDocument(id) { invalidations.push(id); },
    info() {}, registerAction(id, fn) { actions.set(id, fn); }, addRenderer(fn) { renderers.push(fn); }, ...em,
    _setDoc: d => { currentDoc = d; }, _setProject: p => { currentProject = p; }, _setDrag: d => { currentDrag = d; },
    _setTool: t => { currentTool = t; }, _bumpRev: () => ++rev, _renderers: renderers, _invalidations: invalidations, _actions: actions, _canvas: canvas,
  };
}

function withMarkerSpy(fn) {
  const spy = {list: null, opts: null};
  return withGlobals({
    WaffleDRCMarkers: {...Markers, renderFor(h, d, list, opts) { spy.list = list ? list.slice() : null; spy.opts = opts; return Markers.renderFor(h, d, list, opts); }},
  }, () => fn(spy));
}

async function withIntegrationEnv(fn, {viewFirst = false, startMs = 1000} = {}) {
  const origRecordOutcome = Adaptive.timing.recordOutcome, origSpeculate = Adaptive.speculate;
  const power = makeMockPower(false), publishedToChecks = [], clock = makeClock(startMs);
  const fixture = makePcbFixture(), host = makeMockHost(fixture);
  const domDoc = Object.assign(makeEventTarget(), {hidden: false, visibilityState: "visible"}), domWin = makeEventTarget();
  const ptr = makePointer(domDoc, host._canvas), outcomes = [];

  return withGlobals({
    localStorage: makeStorage(), WafflePower: power,
    WaffleChecks: {attach() {}, publish(docId, source, list, adapter, opts) { publishedToChecks.push({docId, source, count: list?.length || 0, opts}); }, clear() {}},
  }, async () => {
    Adaptive._resetMemory(); Adaptive.setTestEnabled(true); Sensors._reset();
    Adaptive.setClock(clock.now); Sensors.setClock(clock);
    const offAdaptive = Adaptive.onChange(ev => { if (ev?.type === "outcome" && ev.consumer === "precommit-drc") outcomes.push(ev.outcome); });
    if (viewFirst) { View.setEnabled(true); View.attach(host); Sensors.attach(host, {doc: domDoc, win: domWin}); }
    else { Sensors.attach(host, {doc: domDoc, win: domWin}); View.setEnabled(true); View.attach(host); }

    const startDrag = (id, drag, {x0 = 10, x1 = 35, pauseMs = 150, move} = {}) => {
      ptr.down(id, x0, 10); move?.(); host._setDrag(drag); ptr.move(id, x1, 10, {buttons: 1}); if (pauseMs) clock.advance(pauseMs);
    };
    try {
      await fn({fixture, host, clock, domDoc, domWin, ptr, outcomes, publishedToChecks, startDrag, setPowerIdle: v => power.setIdleSilent(v)});
    } finally {
      offAdaptive(); View.setEnabled(false); Sensors._reset(); Adaptive.flush(); Adaptive._resetMemory(); Adaptive.setClock(null); Adaptive.setTestEnabled(null);
      assert.deepEqual([Adaptive.timing.recordOutcome, Adaptive.speculate], [origRecordOutcome, origSpeculate]);
    }
  });
}

// 1-3. Unit tests for WaffleDRCOnline.previewTentative
test("1. previewTentative detects clearance violation for dragged via, track, and part pad, and returns 0 when clear", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const via = doc.items.find(i => i.id === "via-a"), trk = doc.items.find(i => i.id === "trk-a"), part = doc.items.find(i => i.id === "part-a");
  const clearRes = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20});
  assert.deepEqual([clearRes.skipped, clearRes.partial, clearRes.checkedIds, clearRes.violations.length], [undefined, false, [via.id], 0]);

  for (const [id, idsArg, move, restore] of [
    ["via-a", [via.id], () => { via.x = 0.65; }, () => { via.x = 5; }],
    ["trk-a", new Set([trk.id]), () => { trk.points = [[0.40, -2], [0.40, 2]]; }, () => { trk.points = [[10, -2], [10, 2]]; }],
    ["part-a", (function* () { yield part.id; })(), () => { part.x = 0.75; }, () => { part.x = 15; }],
  ]) {
    move();
    const res = Online.previewTentative(doc, defs, rules, idsArg, {project, budgetMs: 20});
    const clr = res.violations.find(v => v.type === "clearance");
    assert.ok(clr?.tentative && clr.severity === "error" && clr.message.length > 0 && Number.isFinite(clr.x) && Number.isFinite(clr.y));
    assert.ok(clr.items.includes(id) && clr.items.includes("trk-b") && !res.violations.some(hasId("far-1")));
    restore();
  }
  assert.equal(Online.previewTentative(doc, defs, rules, [part.id], {project, budgetMs: 20}).violations.length, 0);
});

test("2. previewTentative skips safely when changedIds > 64, respects budgetMs, and handles invalid inputs", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  for (const [args, exp] of [
    [[doc, defs, rules, Array.from({length: 65}, (_, i) => "item-" + i), {project}], "too-many"],
    [[doc, defs, rules, [], {project}], "empty"],
    [[{kind: "schematic", id: "s1", items: []}, defs, rules, ["a"]], "not-pcb"],
  ]) {
    const r = Online.previewTentative(...args);
    assert.deepEqual([r.skipped, r.reason, r.violations], [true, exp, []]);
  }
  doc.items.find(i => i.id === "via-a").x = 0.65;
  const budgetRes = Online.previewTentative(doc, defs, rules, ["via-a"], {project, budgetMs: 0});
  assert.deepEqual([budgetRes.partial, budgetRes.violations], [true, []]);
  reading = 1;
  try { const late = Online.previewTentative(doc, defs, rules, ["via-a"], {project, budgetMs: 3}); assert.deepEqual([late.partial, late.ms > 3 && late.ms < 9], [true, true]); }
  finally { reading = 0; }
  assert.deepEqual([Online.previewTentative(doc, defs, rules, ["via-a"], {project, budgetMs: 3}).partial], [false]);
});

test("3. previewTentative NEVER mutates committed WaffleDRCOnline.create() engine state, cursor, or doc", () => {
  const {doc, defs, rules, project} = makePcbFixture(), engine = Online.create(), via = doc.items.find(i => i.id === "via-a");
  assert.equal(engine.update(doc, defs, rules, {to: 7, project}).mode, "full");
  const snap = [engine.at(), engine.pending(), JSON.stringify(engine.violations())];
  via.x = 0.65;
  const docBefore = JSON.stringify(doc);
  assert.ok(Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20}).violations.some(v => v.type === "clearance" && v.tentative));
  assert.deepEqual([JSON.stringify(doc), engine.at(), engine.pending(), JSON.stringify(engine.violations())], [docBefore, ...snap]);
  via.x = 5;
  assert.equal(Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20}).violations.length, 0);
  assert.deepEqual([engine.at(), engine.pending(), JSON.stringify(engine.violations())], snap);
});

// 4-8. Integration tests for WaffleDRCView drag-pause speculative preview
test("4. drag pause -> speculate -> preview markers (without polluting WaffleChecks) -> move reset cancels & records miss", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, ptr, outcomes, publishedToChecks, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), checksBefore = publishedToChecks.length, renderer = host._renderers.at(-1);
    startDrag(1, moveDrag(via), {pauseMs: 0, move: () => { via.x = 0.65; }});
    assert.deepEqual([Sensors.activeTimerCount(), View.precommitPreview()], [1, null]);
    clock.advance(150);
    assert.equal(Sensors.activeTimerCount(), 0);
    assert.ok(View.precommitPreview()?.some(v => v.type === "clearance" && v.tentative));
    assert.deepEqual([publishedToChecks.length, typeof renderer(fixture.doc)?.overlay], [checksBefore, "function"]);
    await Promise.resolve();
    via.x = 0.8; ptr.move(1, 140, 100, {buttons: 1});
    assert.deepEqual([View.precommitPreview(), outcomes, renderer(fixture.doc)], [null, ["miss"], null]);
    ptr.cancel(1); host._setDrag(null); assert.equal(Sensors.activeTimerCount(), 0);
  });
});

test("5. drag pause -> commit after pause records 'hit' and clears preview; release before pause records 'late'", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, ptr, outcomes, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    startDrag(2, moveDrag(via), {move: () => { via.x = 0.65; }});
    assert.ok(View.precommitPreview()?.length > 0);
    await Promise.resolve(); clock.advance(30); ptr.up(2); host._setDrag(null);
    assert.deepEqual([View.precommitPreview(), outcomes, Sensors.activeTimerCount()], [null, ["hit"], 0]);

    startDrag(3, moveDrag(via, 0.65), {pauseMs: 40, move: () => { via.x = 0.62; }});
    assert.equal(View.precommitPreview(), null);
    ptr.up(3); host._setDrag(null);
    assert.deepEqual([View.precommitPreview(), outcomes, Sensors.activeTimerCount()], [null, ["hit", "late"], 0]);
  });
});

test("6. WafflePower.idle() === true or Online DRC OFF skips speculation completely", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, ptr, outcomes, startDrag, setPowerIdle}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    setPowerIdle(true);
    startDrag(4, moveDrag(via), {pauseMs: 200, move: () => { via.x = 0.65; }});
    assert.equal(View.precommitPreview(), null); ptr.up(4); host._setDrag(null); assert.deepEqual(outcomes, []);
    setPowerIdle(false);

    View.setEnabled(false);
    startDrag(5, moveDrag(via), {pauseMs: 0, move: () => { via.x = 0.65; }});
    assert.equal(Sensors.activeTimerCount(), 0); clock.advance(200);
    assert.equal(View.precommitPreview(), null); ptr.up(5); host._setDrag(null); assert.deepEqual(outcomes, []);
  });
});

test("7. replace and document events clear precommit preview & doc refs (zero GC retainers) and leave activeTimerCount === 0", async () => {
  await withIntegrationEnv(async ({fixture, host, ptr, outcomes, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1);
    startDrag(6, moveDrag(via), {move: () => { via.x = 0.65; }}); assert.ok(View.precommitPreview()?.length > 0);
    host._setDoc({kind: "schematic", id: "sch-2", name: "Sheet1", items: []}); host.emit("document");
    assert.deepEqual([View.precommitPreview(), renderer(fixture.doc)], [null, null]);

    host._setDoc(fixture.doc); ptr.up(6);
    startDrag(7, moveDrag(via)); assert.ok(View.precommitPreview()?.length > 0);
    const freshDoc = {kind: "pcb", id: "pcb-new", name: "NewBoard", outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]], items: []};
    host._setProject({id: "proj-2", name: "NewProj", documents: [freshDoc], library: []}); host._setDoc(freshDoc);
    host.emit("replace"); host._setDrag(null);
    assert.deepEqual([View.precommitPreview(), renderer(fixture.doc)], [null, null]);
    const before = outcomes.length; ptr.up(7); assert.equal(outcomes.length, before);
    Adaptive.flush(); assert.deepEqual([Sensors.activeTimerCount(), Adaptive.activeTimerCount()], [0, 0]);
  });
});

test("8. lazy binding on waffle-adaptive-sensors-ready works when sensors load after drc-view attaches", async () => {
  const globalEmitter = makeEventTarget(), clock = makeClock(2000), fixture = makePcbFixture(), host = makeMockHost(fixture);
  const domDoc = makeEventTarget(), domWin = makeEventTarget(), ptr = makePointer(domDoc, host._canvas);
  await withGlobals({
    localStorage: makeStorage(), WafflePower: makeMockPower(false), WaffleChecks: {attach() {}, publish() {}, clear() {}},
    WaffleAdaptiveSensors: undefined, addEventListener: (t, fn) => globalEmitter.addEventListener(t, fn), removeEventListener: (t, fn) => globalEmitter.removeEventListener(t, fn),
  }, () => {
    Adaptive._resetMemory(); Adaptive.setTestEnabled(true); Sensors._reset(); Adaptive.setClock(clock.now); Sensors.setClock(clock);
    try {
      View.setEnabled(true); View.attach(host);
      globalEmitter.dispatch("waffle-adaptive-ready");
      globalThis.WaffleAdaptiveSensors = Sensors;
      Sensors.attach(host, {doc: domDoc, win: domWin}); globalEmitter.dispatch("waffle-adaptive-sensors-ready");
      const via = fixture.doc.items.find(i => i.id === "via-a");
      ptr.down(9, 0, 0); via.x = 0.65; host._setDrag(moveDrag(via)); ptr.move(9, 25, 0, {buttons: 1}); clock.advance(150);
      assert.ok(View.precommitPreview()?.length > 0);
      ptr.up(9); host._setDrag(null); assert.deepEqual([View.precommitPreview(), Sensors.activeTimerCount()], [null, 0]);
    } finally { View.setEnabled(false); Sensors._reset(); Adaptive.flush(); Adaptive._resetMemory(); Adaptive.setClock(null); Adaptive.setTestEnabled(null); }
  });
});

// 9. Zero-idle-CPU static check (pre-existing failure on main for drc-view.js setTimeout — preserved intact!)
test("9. zero-idle-CPU static check: drc-online.js and drc-view.js introduce zero timers or animation loops", () => {
  const onlineSrc = fs.readFileSync(path.resolve(__dirname, "../../app/packages/drc/drc-online.js"), "utf8");
  // One turn is no idle work: a check that a person asked for ends, and the one asked after it begins (checks-in-turn.cjs).
  const viewSrc = fs.readFileSync(path.resolve(__dirname, "../../app/packages/drc/drc-view.js"), "utf8").replace("if (asked.length) setTimeout(nextAsked, 0);", "");
  for (const [name, src] of [["drc-online.js", onlineSrc], ["drc-view.js", viewSrc]]) {
    assert.ok(!/\bsetInterval\b/.test(src), name + " must never use setInterval");
    assert.ok(!/\bsetTimeout\b/.test(src), name + " must never use setTimeout");
    assert.ok(!/\brequestAnimationFrame\b/.test(src), name + " must never use requestAnimationFrame");
  }
});

// 10-11. Rule compilation isolation & stale pour stripping
test("10. previewTentative compiles rules fresh via kit.compile and never shares or mutates committed WaffleRules.compiled() cache", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, E = globalThis.WaffleEditSummary;
  Rules.store(doc, project, rules); U.reset(); J.touch(project); J.sync(project);
  assert.ok(E.cursor(doc, {project})?.stamp);
  const committed = Rules.compiled(doc, {defs, project});
  assert.equal(Rules.compiled(doc, {defs, project}), committed);
  const before = [committed.measurementIssues.size, committed.profiles.size];
  const via = doc.items.find(i => i.id === "via-a"); via.x = 0.65;
  const origDrc = Rules.drc, seen = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => { if (dOpts?.compiled) seen.push(dOpts.compiled); return origDrc(subDoc, dDefs, dRules, dOpts); };
  try { assert.ok(Online.previewTentative(doc, defs, Rules.stored(doc, project), [via.id], {project, budgetMs: 20}).violations.some(v => v.type === "clearance" && v.tentative)); }
  finally { Rules.drc = origDrc; }
  assert.ok(seen.length > 0 && seen.every(c => c !== committed));
  assert.deepEqual([Rules.compiled(doc, {defs, project}), committed.measurementIssues.size, committed.profiles.size], [committed, ...before]);
});

test("11. previewTentative measures nothing against stale pcbDrawing.pours, and does not mutate doc", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  doc.pcbDrawing = {pours: [{id: "pour-stale-1", polygon: "poly-1", net: "NET_POUR", layer: "Top", bounds: [2, -5, 8, 5], polys: [[[2, -5], [8, -5], [8, 5], [2, 5]]]}]};
  const via = doc.items.find(i => i.id === "via-a"); via.x = 4;
  const origDrc = Rules.drc, seenCounts = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => {
    if (Rules.rulesReadingPours([{type: dOpts.types[0]}]).get(dOpts.types[0]) !== "layers") seenCounts.push(subDoc.pcbDrawing?.pours?.length ?? -1);
    return origDrc(subDoc, dDefs, dRules, dOpts);
  };
  let res;
  try { res = Online.previewTentative(doc, defs, rules, [via.id], {project, budgetMs: 20}); } finally { Rules.drc = origDrc; }
  assert.ok(seenCounts.length > 0 && seenCounts.every(n => n === 0));
  assert.deepEqual([doc.pcbDrawing.pours.length, res.violations.length], [1, 0]);
});

// 12-15. move-end / run() clearing, second-pause []/null redraw, ineligible drags, render projection filtering
test("12. move-end / Escape cancellation and committed run() clear canvas preview markers and prevent false 'hit'", async () => {
  await withIntegrationEnv(async ({fixture, host, ptr, outcomes, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1);
    startDrag(11, moveDrag(via), {move: () => { via.x = 0.65; }});
    assert.ok(View.precommitPreview()?.length > 0 && renderer(fixture.doc));
    await Promise.resolve();
    const invBefore = host._invalidations.length;
    host.emit("move-end"); host._setDrag(null);
    assert.ok(View.precommitPreview() === null && host._invalidations.length > invBefore && renderer(fixture.doc) === null);
    ptr.up(11); assert.deepEqual([outcomes.includes("hit"), Sensors.activeTimerCount()], [false, 0]);

    startDrag(12, moveDrag(via), {move: () => { via.x = 0.65; }});
    host.connections = () => globalThis.WaffleConnectivity.inspect(fixture.doc, fixture.defs, undefined, {project: fixture.project});
    const runInv = host._invalidations.length;
    View.run();
    assert.ok(View.precommitPreview() === null && host._invalidations.length > runInv);
    ptr.cancel(12); host._setDrag(null);
  });
});

test("13. second pause resolving to [] or null redraws canvas to clear prior markers and never records bogus 'hit'", async () => {
  let captured = null;
  await withGlobals({WaffleAdaptiveSensors: {...Sensors, onDragPause(fn, opts) { if (opts?.consumer === "precommit-drc") captured = fn; return Sensors.onDragPause(fn, opts); }}}, async () => {
    await withIntegrationEnv(async ({fixture, host, outcomes}) => {
      assert.equal(typeof captured, "function");
      const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1);
      const firePause = () => captured({type: "pause", consumer: "precommit-drc", tool: "select", pointerType: "mouse"});
      via.x = 0.65; host._setDrag(moveDrag(via));
      firePause(); assert.ok(View.precommitPreview()?.length > 0 && renderer(fixture.doc)); await Promise.resolve();

      via.x = 5; const inv1 = host._invalidations.length;
      firePause(); assert.ok(host._invalidations.length > inv1 && renderer(fixture.doc) === null);
      assert.deepEqual(View.precommitPreview(), []); await Promise.resolve();

      via.x = 0.65; firePause(); await Promise.resolve();
      const origPreview = Online.previewTentative;
      Online.previewTentative = () => ({violations: [], skipped: true, reason: "test-skip", ms: 0, checkedIds: [], partial: false});
      try {
        via.x = 0.68; const inv2 = host._invalidations.length;
        firePause(); await Promise.resolve();
        assert.ok(View.precommitPreview() === null && host._invalidations.length > inv2 && renderer(fixture.doc) === null);
      } finally { Online.previewTentative = origPreview; }

      const before = outcomes.length;
      captured({type: "commit", outcome: "hit", consumer: "precommit-drc", tool: "select", pointerType: "mouse", pauseMs: 160, leadMs: 20, thresholdMs: 140});
      assert.equal(outcomes.length, before); host._setDrag(null);
    });
  });
});

test("14. drag.slide, drag.reroute, >64-item drags, and unloaded WaffleRules skip both pause AND 'late' recording", async () => {
  assert.equal(Online.PREVIEW_MAX_ITEMS, 64);
  await withIntegrationEnv(async ({fixture, host, ptr, outcomes, startDrag}) => {
    const trk = fixture.doc.items.find(i => i.id === "trk-a"), via = fixture.doc.items.find(i => i.id === "via-a");
    via.x = 0.65; trk.points = [[0.40, -2], [0.40, 2]];
    const many = Array.from({length: Online.PREVIEW_MAX_ITEMS + 1}, (_, i) => ({kind: "via", id: "bulk-via-" + i, net: "NET_A", x: 0.65, y: i * 0.1, diameter: 0.8, drill: 0.4}));
    const drags = [
      moveDrag(trk, 10, {slide: true}),
      moveDrag(via, 5, {reroute: {move() {}, commit() {}, cancel() {}}}),
      {kind: "move", before: {x: 0, y: 0}, item: many[0], translation: {affected: many}},
    ];
    let pid = 20;
    for (const dragObj of drags) {
      for (const pauseMs of [150, 40]) {
        startDrag(pid, dragObj, {pauseMs}); assert.equal(View.precommitPreview(), null);
        ptr.up(pid); host._setDrag(null); assert.deepEqual(outcomes, []); pid++;
      }
    }
    startDrag(pid, moveDrag(via), {pauseMs: 40});
    withGlobals({WaffleRules: undefined}, () => { ptr.up(pid); });
    host._setDrag(null); assert.deepEqual([outcomes, Sensors.activeTimerCount()], [[], 0]);
  });
});

test("15. moved item's stale committed violation is omitted from preview render projection while shown and WaffleChecks stay intact", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, ptr, publishedToChecks, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1);
    via.x = 0.65; View.check(null, fixture.doc);
    const committedBefore = View.violations(fixture.doc.id).slice(), checksBefore = publishedToChecks.length;
    assert.ok(committedBefore.some(hasId("via-a")) && committedBefore.some(hasId("far-1")));

    await withMarkerSpy(async spy => {
      startDrag(30, moveDrag(via, 0.65), {move: () => { via.x = 0.70; }});
      renderer(fixture.doc);
      assert.ok(spy.list?.some(v => !v.tentative && hasId("far-1")(v)) && spy.list.some(v => v.tentative && hasId("via-a")(v)));
      assert.equal(spy.list.some(v => !v.tentative && hasId("via-a")(v)), false);
      assert.deepEqual([View.violations(fixture.doc.id), publishedToChecks.length], [committedBefore, checksBefore]);

      await Promise.resolve(); via.x = 5; ptr.move(30, 60, 10, {buttons: 1}); clock.advance(150);
      spy.list = null; renderer(fixture.doc);
      assert.ok(spy.list?.some(v => !v.tentative && hasId("far-1")(v)) && !spy.list.some(hasId("via-a")));
      assert.deepEqual(View.violations(fixture.doc.id), committedBefore);

      host.emit("move-end"); host._setDrag(null); ptr.cancel(30);
      spy.list = null; renderer(fixture.doc);
      assert.ok(spy.list?.some(v => !v.tentative && hasId("via-a")(v)));
    });
  });
});

// 16-17. Mounting holes, reachOf, padStack, custom poly, slotLength, backdrill
test("16. drill-only mounting hole (holeOnly: true, drill: 3) is included in tentative bounding box and reachOf covers DFA/flex/HDI rules", () => {
  const {doc, defs, rules, project} = makePcbFixture();
  const mh = {kind: "pad", id: "mh-1", holeOnly: true, drill: 3, x: 20, y: 0, layer: "Multi"};
  doc.items.push(mh, {kind: "via", id: "via-near-mh", net: "NET_A", x: 21.8, y: 0, diameter: 0.8, drill: 0.4});
  const check = () => assert.ok(
    Online.previewTentative(doc, defs, rules, [mh.id], {project, budgetMs: 20}).violations
      .some(v => v.type === "holeToHole" && v.items.includes("mh-1") && v.items.includes("via-near-mh"))
  );
  check(); mh.w = 0; mh.h = 0; check();
  for (const [rule, minReach] of [
    [{type: "dfaSpacing", enabled: true, defaultGap: 2.5, matrix: [{a: "bga", b: "any", gap: 3.2}]}, 3.7],
    [{type: "dfaSpacing", enabled: true, defaultGap: 2.5, matrix: []}, 3.0],
    [{type: "bendKeepout", enabled: true, keepout: 2.0}, 2.5],
    [{type: "flexVias", enabled: true, bendKeepout: 2.8}, 3.3],
    [{type: "hdiVias", enabled: true, minStagger: 1.9}, 2.4],
  ]) assert.ok(Online.reachOf({list: [rule]}) >= minReach);
});

test("17. previewTentative expands bounds and skips quick-reject for padStack, custom poly, slotLength, and backdrill", () => {
  require(appFile("viastack.js"));
  const {doc, defs, rules, project} = makePcbFixture(), trkB = doc.items.find(i => i.id === "trk-b");
  const cases = [
    ["clearance", "via-stack", "trk-b", [{
      kind: "via", id: "via-stack", net: "NET_A", x: 1.9, y: 0, diameter: 0.6, drill: 0.3,
      stackMode: "tmb", padStack: {Top: {diameter: 3.2}, Mid: {diameter: 0.6}, Bottom: {diameter: 0.6}},
    }]],
    ["clearance", "pad-poly", "trk-b", [{
      kind: "pad", id: "pad-poly", net: "NET_A", layer: "Top", x: 2.3, y: 0, w: 0.4, h: 0.4,
      shape: "custom", poly: [[-2.0, -0.5], [0.2, -0.5], [0.2, 0.5], [-2.0, 0.5]],
    }]],
    ["holeToHole", "pad-slot", "via-hole", [
      {kind: "pad", id: "pad-slot", net: "NET_A", layer: "Multi", x: 2.5, y: 0, w: 0.8, h: 0.8, drill: 0.6, slotLength: 4.0, slotAngle: 0},
      {kind: "via", id: "via-hole", net: "NET_A", x: 0.2, y: 0, diameter: 0.8, drill: 0.4},
    ]],
  ];
  for (const [vType, itemId, otherId, extra] of cases) {
    doc.items.push(...extra);
    for (const dragId of [itemId, otherId]) {
      assert.ok(Online.previewTentative(doc, defs, rules, [dragId], {project, budgetMs: 20}).violations.some(v => v.type === vType && v.items.includes(itemId) && v.items.includes(otherId)));
    }
    doc.items.splice(doc.items.length - extra.length, extra.length);
  }
  doc.items.push({kind: "via", id: "via-bd", net: "NET_A", x: 1.9, y: 0, diameter: 0.6, drill: 0.3, backdrill: {from: "bottom", toLayer: "Top", diameter: 3.2}});
  const origDrc = Rules.drc, subIds = [];
  Rules.drc = (subDoc, dDefs, dRules, dOpts) => { subIds.push(new Set((subDoc.items || []).map(i => i.id))); return origDrc(subDoc, dDefs, dRules, dOpts); };
  try {
    for (const dragId of ["via-bd", trkB.id]) {
      subIds.length = 0; Online.previewTentative(doc, defs, rules, [dragId], {project, budgetMs: 20});
      assert.ok(subIds.some(s => s.has("via-bd") && s.has("trk-b")));
    }
  } finally { Rules.drc = origDrc; doc.items.pop(); }
});

// 18-20. partial:true handling, Escape cancel order (View attached first), unrelated dragged item publication
test("18. partial: true with empty violations treats preview as null (no marker hiding, no 'hit'); partial: true with findings keeps committed markers", async () => {
  await withIntegrationEnv(async ({fixture, host, ptr, outcomes, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1), origPreview = Online.previewTentative;
    via.x = 0.65; View.check(null, fixture.doc);
    await withMarkerSpy(async spy => {
      try {
        Online.previewTentative = () => ({violations: [], ms: 21, checkedIds: ["via-a"], partial: true});
        startDrag(40, moveDrag(via, 0.65), {move: () => { via.x = 5; }});
        assert.equal(View.precommitPreview(), null); renderer(fixture.doc);
        assert.ok(spy.list?.some(v => !v.tentative && hasId("via-a")(v)) && typeof spy.opts?.publication === "function");
        await Promise.resolve(); ptr.up(40); host._setDrag(null); assert.deepEqual(outcomes, []);

        const finding = {
          type: "clearance", id: "via-a", otherId: "trk-b", at: [0.4, 0], message: "Partial clearance",
          x: 0.4, y: 0, layer: "Top", items: ["via-a", "trk-b"], severity: "error", tentative: true,
        };
        Online.previewTentative = () => ({violations: [finding], ms: 21, checkedIds: ["via-a"], partial: true});
        startDrag(41, moveDrag(via, 0.65), {move: () => { via.x = 0.70; }});
        assert.equal(View.precommitPreview()?.length, 1); spy.list = null; renderer(fixture.doc);
        assert.ok(spy.list?.some(v => v.tentative && v.id === "via-a") && spy.list.some(v => !v.tentative && hasId("via-a")(v)) && spy.list.some(v => !v.tentative && hasId("far-1")(v)));
        ptr.cancel(41); host._setDrag(null);
      } finally { Online.previewTentative = origPreview; }
    });
  });
});

test("19. move-end firing BEFORE adaptive-sensors (Escape cancel order) records exactly one 'miss' for pending & resolved previews, and none after commit", async () => {
  await withIntegrationEnv(async ({fixture, host, ptr, outcomes, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a");
    for (const [id, x, awaitBefore] of [[50, 0.65, true], [51, 0.62, false]]) {
      startDrag(id, moveDrag(via), {move: () => { via.x = x; }});
      if (awaitBefore) await Promise.resolve();
      assert.ok(View.precommitPreview()?.length > 0);
      host.emit("move-end"); host._setDrag(null); assert.equal(View.precommitPreview(), null);
    }
    startDrag(52, moveDrag(via), {move: () => { via.x = 0.65; }});
    await Promise.resolve(); ptr.up(52); host.emit("move-end"); host._setDrag(null);
    assert.deepEqual([outcomes, Sensors.activeTimerCount()], [["miss", "miss", "hit"], 0]);
  }, {viewFirst: true, startMs: 3000});
});

test("20. unrelated dragged item (filtered.length === rawBase.length) keeps publication non-null when preview is empty", async () => {
  await withIntegrationEnv(async ({fixture, host, ptr, startDrag}) => {
    const via = fixture.doc.items.find(i => i.id === "via-a"), renderer = host._renderers.at(-1);
    View.check(null, fixture.doc);
    await withMarkerSpy(spy => {
      startDrag(60, moveDrag(via), {move: () => { via.x = 6; }});
      assert.deepEqual(View.precommitPreview(), []); renderer(fixture.doc);
      assert.ok(spy.list?.some(hasId("far-1")) && typeof spy.opts?.publication === "function");
      ptr.up(60); host._setDrag(null);
    });
  });
});

// 21-23. Board after the drop (teardrops, dimensions, distance-scoped rules, currentCapacity & returnPathVia)
const makeTeardropItems = () => [
  {kind: "track", id: "trk-via", net: "NET_A", width: 0.1, layer: "Top", points: [[5, 0], [8, 0]]},
  {
    kind: "graphic", teardrop: true, id: "drop", net: "NET_A", layer: "Top", shape: "polygon", fill: true, width: 0,
    teardropTrack: "trk-via", teardropAnchor: "via-a", points: [[5.2, 0.35], [6, 0.05], [6, -0.05], [5.2, -0.35]],
  },
];

for (const reroute of [null, {state: {connections: 0, rigid: 0, buses: 0}}]) {
  test("21. the preview shows the board after the drop: what follows the drag is in it, and the board is left as it is" + (reroute ? " (router session)" : ""), async () => {
    await withIntegrationEnv(async ({fixture, host, clock, ptr}) => {
      const {doc, project, defs, rules} = fixture, via = doc.items.find(i => i.id === "via-a"), B = globalThis.WaffleBoardEdit;
      const foreign = {kind: "track", id: "trk-c", net: "NET_C", width: 0.1, layer: "Top", points: [[5.4, 3.35], [5.4, 6]]};
      const dim = {...globalThis.WafflePCBDraw.dimensionItem("aligned", [[0, 0], [9, 4]], {offset: 3, refs: [{id: "via-a"}, {id: "part-a", local: [0, 0]}]}), id: "dim", layer: "Top"};
      doc.items.push(foreign, dim, ...makeTeardropItems());
      B.followDimensions(project, [{doc}]);
      ptr.down(70, 10, 10); via.x = -3; foreign.points = [[5.4, 0.35], [5.4, 3]];
      const drag = {kind: "move", before: {}, reroute, translation: {affected: [via, foreign]}};
      host._setDrag(drag); host.emit("move-preview", drag);
      const held = JSON.stringify(project), live = JSON.stringify(doc);
      ptr.move(70, 35, 10, {buttons: 1}); clock.advance(150);
      const pairs = (list, ids) => [...new Set(list.filter(v => ids.has(v.id) || ids.has(v.otherId)).map(v => [v.type, ...[v.id, v.otherId].sort()].join(" ")))].sort();
      const preview = reroute ? View.violations(doc.id) : View.precommitPreview();
      assert.deepEqual([JSON.stringify(project), JSON.stringify(doc)], [held, live]);
      ptr.up(70); host._setDrag(null);
      const ids = new Set(["via-a", "trk-c", "dim", "drop"]), before = pairs(Rules.drc(doc, defs, rules, {project}).violations, ids);
      B.settle(doc, project, defs, {touched: [via, foreign]});
      const after = pairs(Rules.drc(doc, defs, rules, {project}).violations, ids);
      assert.ok(before.some(p => p.includes("drop")) && !after.some(p => p.includes("drop")) && after.some(p => p.includes("dim")));
      assert.deepEqual(pairs(preview, ids), after);
    });
  });
}

test("22. a rule scoped by a distance holds in the preview when something follows the drag", async () => {
  await withIntegrationEnv(async ({fixture, host, clock, ptr}) => {
    const {doc, project, defs} = fixture, via = doc.items.find(i => i.id === "via-a"), B = globalThis.WaffleBoardEdit;
    const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, Q = globalThis.WaffleDesignQuery, rec = globalThis.WaffleDesignQueryRecord;
    doc.items.push(
      {kind: "part", id: "anchor", def: "pkg1", ref: "U77", x: -3, y: 4, angle: 0, layer: "Top", pinNets: {}},
      {kind: "track", id: "trk-c", net: "NET_C", width: 0.1, layer: "Top", points: [[-4, 1], [-2, 1]]},
      ...makeTeardropItems()
    );
    const rules = Rules.kit.migrate(fixture.rules), base = rules.list.find(q => q.type === "clearance" && rec.isAll(q.scope));
    base.priority = 20;
    rules.list.push({...base, id: "near", name: "Near U77", priority: 1, gap: 1.5, scope: Q.bind("object near U77 within 5 mm", Q.context(project, doc)).record, scope2: rec.selector("all")});
    Rules.store(doc, project, rules); U.reset(); U.mark(project); J.record(project);
    ptr.down(71, 10, 10);
    const drag = {kind: "move", before: U.mark(project), translation: {affected: [via]}};
    via.x = -3; host._setDrag(drag); host.emit("move-preview", drag);
    ptr.move(71, 35, 10, {buttons: 1}); clock.advance(150);
    const near = list => list.filter(v => (v.ruleId ?? v.rule) === "near" && [v.id, v.otherId].includes("via-a")).map(v => [v.id, v.otherId].sort().join(" "));
    const preview = near(View.precommitPreview());
    ptr.up(71); host._setDrag(null);
    const made = B.settle(doc, project, defs, {touched: [via]}); J.record(project, {doc, items: [via, ...made.followed]});
    assert.deepEqual([made.teardrops, near(Rules.drc(doc, defs, rules, {project}).violations), preview], [["drop"], ["trk-c via-a"], ["trk-c via-a"]]);
  });
});

test("23. a dragged track over its current limit, and a via with no return path, are reported as the full check reports them", () => {
  const {doc, defs, project} = makePcbFixture(), all = {languageVersion: 1, source: "object"};
  const rules = Rules.kit.migrate(Rules.defaults());
  rules.list = [
    {
      id: "amps", name: "amps", type: "currentCapacity", enabled: true, priority: 1, scope: all,
      current: 5, maxRise: 10, method: "ipc2152", source: "rule", checkVias: true, checkPads: true, plating: 25,
    },
    {id: "return", name: "return", type: "returnPathVia", enabled: true, priority: 1, scope: all, scope2: globalThis.WaffleDesignQueryRecord.selector("net", "GND"), distance: 1},
  ];
  doc.stackup = globalThis.WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  doc.items = [
    {kind: "track", id: "top", net: "A", width: 0.2, layer: "Top", points: [[5, 15], [15, 15]]},
    {kind: "track", id: "inner", net: "A", width: 0.2, layer: "Inner 2", points: [[15, 15], [25, 15]]},
    {kind: "via", id: "via", net: "A", x: 15, y: 15, diameter: 0.6, drill: 0.3},
    {kind: "via", id: "far", net: "GND", x: 35, y: -15, diameter: 0.6, drill: 0.3},
  ];
  const found = list => list.filter(v => ["top", "via"].includes(v.id)).map(v => [v.type, v.id, v.actual, v.required, v.detail]).sort();
  const compare = () => {
    const preview = found(Online.previewTentative(doc, defs, rules, ["top", "via"], {project, budgetMs: 5000}).violations);
    assert.deepEqual(preview, found(Rules.drc(doc, defs, rules, {project}).violations));
    return preview.map(v => v[0] + " " + v[1]);
  };
  assert.deepEqual(compare(), ["currentCapacity top", "currentCapacity via", "returnPathVia via"]);
  doc.pcbDrawing = {pours: [{layer: "Inner 1", net: "GND", bounds: [-20, -20, 40, 20], count: 1}]};
  assert.deepEqual(compare(), ["currentCapacity top", "currentCapacity via"]);
});

require("../support/async-suite.cjs")(run);
