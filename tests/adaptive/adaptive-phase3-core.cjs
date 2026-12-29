"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  makeEventTarget, makeClock, makeStorage, withGlobals,
  makeMockPower, makeMockIdle, makeMockLazy, makeMockHostDocuments,
  makePointer, makeSensorEnv, makeTestRunner, times,
} = require("../support/adaptive-harness.cjs");

const Adaptive = require(path.resolve(__dirname, "../../app/shell/workbench/adaptive.js"));
const Sensors = require(path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js"));
const {test, run} = makeTestRunner("adaptive-phase3-core", {
  summary: n => `\nAll ${n} adaptive-phase3-core tests passed.`,
  afterEach() { Sensors._reset(); Adaptive._resetMemory(); Adaptive.setTestEnabled(null); Adaptive.setClock(null); },
});

const defaultThresholds = {"precommit-drc": 80, "pour-refill": 180, "drag-pause": 140};
const makeEnv = (opts = {}) => makeSensorEnv({
  tool: "move-object", docKind: "pcb", secondaryId: "torn-off-canvas",
  drag: {kind: "move", before: {items: [{id: "U1"}]}},
  thresholds: opts.thresholds || defaultThresholds, ...opts,
});
const makeDoc = win => Object.assign(makeEventTarget(), {nodeType: 9, hidden: false, visibilityState: "visible", defaultView: win});

function withAttached(opts, fn, globals = {}) {
  const env = makeEnv(opts);
  return withGlobals({WaffleAdaptive: env.fakeAdaptive, ...globals}, () => {
    Sensors.setClock(env.clock);
    Sensors.attach(env.host, {doc: env.doc, win: env.win});
    return fn(env);
  });
}

test("1. onDragPause multiplexes precommit-drc (80ms) and pour-refill (180ms) on a single timer", () => {
  withAttached({}, env => {
    const p = env.pointer, drcEv = [], pourEv = [];
    const offDrc = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    const offPour = Sensors.onDragPause(ev => pourEv.push(ev), {consumer: "pour-refill", fallbackMs: 180});
    assert.equal(Sensors.activeTimerCount(), 0);

    p.down(1, 0, 0);
    times(5, i => { env.clock.advance(10); p.move(1, (i + 1) * 10, 0); assert.ok(Sensors.activeTimerCount() <= 1 && env.clock.pendingCount() === 1); });
    assert.deepEqual([env.estimateCount(), env.clock.lastDelay()], [2, 80]);
    env.clock.advance(79); assert.deepEqual([drcEv.length, pourEv.length, Sensors.activeTimerCount()], [0, 0, 1]);
    env.clock.advance(1);
    assert.deepEqual([drcEv[0]?.type, drcEv[0]?.consumer, drcEv[0]?.thresholdMs, drcEv[0]?.elapsedMs, pourEv.length, env.clock.lastDelay()], ["pause", "precommit-drc", 80, 80, 0, 100]);
    env.clock.advance(100);
    assert.deepEqual([pourEv[0]?.type, pourEv[0]?.consumer, pourEv[0]?.thresholdMs, pourEv[0]?.elapsedMs, Sensors.activeTimerCount()], ["pause", "pour-refill", 180, 180, 0]);
    env.clock.advance(40); p.up(1, 50, 0);
    assert.deepEqual([env.timingRecords.length, env.timingRecords[0].ms], [1, 220]);
    assert.deepEqual([drcEv[1].type, drcEv[1].outcome, drcEv[1].leadMs, drcEv[1].pauseMs], ["commit", "hit", 140, 220]);
    assert.deepEqual([pourEv[1].type, pourEv[1].outcome, pourEv[1].leadMs, pourEv[1].pauseMs], ["commit", "hit", 40, 220]);

    drcEv.length = pourEv.length = 0;
    p.drag(env.clock, {id: 2, x1: 30, pauseMs: 120, pointerType: "pen"});
    assert.deepEqual([Sensors.activeTimerCount(), env.timingRecords[1].ms], [0, 120]);
    const base = {type: "commit", pauseMs: 120, tool: "move-object", docKind: "pcb", dragKind: "move", pointerType: "pen", pointerId: 2};
    assert.deepEqual(drcEv[1], {...base, outcome: "hit", consumer: "precommit-drc", leadMs: 40, thresholdMs: 80});
    assert.deepEqual(pourEv[0], {...base, outcome: "late", consumer: "pour-refill", leadMs: 0, thresholdMs: 180});

    drcEv.length = pourEv.length = 0;
    p.drag(env.clock, {id: 3, x1: 20, pauseMs: 120, end: null}); p.move(3, 45, 0);
    assert.deepEqual([drcEv[1]?.type, drcEv[1]?.outcome, drcEv[1]?.consumer, pourEv.length, env.clock.lastDelay()], ["reset", "miss", "precommit-drc", 0, 80]);
    drcEv.length = pourEv.length = 0;
    env.clock.advance(100); p.cancel(3);
    assert.deepEqual([drcEv[1]?.type, drcEv[1]?.outcome, pourEv.length, Sensors.activeTimerCount(), env.clock.maxConcurrent()], ["cancel", "miss", 0, 0, 1]);
    offDrc(); offPour();
  });
});

test("2. re-entrant detach() inside consumer 1 safely aborts consumer 2 with activeTimerCount === 0", () => {
  for (const t2 of [180, 80]) {
    withAttached({thresholds: {"precommit-drc": 80, "pour-refill": t2}}, env => {
      const c1 = [], c2 = [];
      const off1 = Sensors.onDragPause(ev => { c1.push(ev.type); if (ev.type === "pause") Sensors.detach(); }, {consumer: "precommit-drc", fallbackMs: 80});
      const off2 = Sensors.onDragPause(ev => c2.push(ev.type), {consumer: "pour-refill", fallbackMs: t2});
      env.pointer.drag(env.clock, {id: 1, x1: 25, end: null});
      assert.doesNotThrow(() => env.clock.advance(250));
      assert.deepEqual([c1[0], c2, Sensors.activeTimerCount(), env.clock.pendingCount(), env.doc.listenerCount()], ["pause", [], 0, 0, 0]);
      off1(); off2();
    });
    Sensors._reset();
  }
  withAttached({thresholds: {"precommit-drc": 80, "pour-refill": 180}}, env => {
    const c2 = [], off1 = Sensors.onDragPause(() => {}, {consumer: "precommit-drc", fallbackMs: 80});
    const off2 = Sensors.onDragPause(ev => c2.push(ev), {consumer: "pour-refill", fallbackMs: 180});
    env.pointer.drag(env.clock, {id: 1, x1: 25, end: null}); assert.equal(env.clock.lastDelay(), 80);
    env.clock.advance(30); off1(); assert.deepEqual([Sensors.activeTimerCount(), env.clock.lastDelay()], [1, 150]);
    off2(); assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    env.clock.advance(300); assert.equal(c2.length, 0);
  });
});

test("3. WaffleHostDocuments attaches torn-off documents when opts.doc is unpinned and cleans up on detach", () => {
  const env = makeEnv(), childWin = makeEventTarget(), childDoc = makeDoc(childWin), hostDocs = makeMockHostDocuments([env.doc]);
  withGlobals({document: env.doc, WaffleHostDocuments: hostDocs, WaffleAdaptive: env.fakeAdaptive}, () => {
    Sensors.setClock(env.clock); Sensors.attach(env.host);
    const mainCount = env.doc.listenerCount();
    assert.ok(hostDocs.listenerCount() === 1 && mainCount > 0 && childDoc.listenerCount() === 0);
    hostDocs.attach(childDoc);
    assert.ok(childDoc.listenerCount() > 0 && childWin.listenerCount() > 0 && env.doc.listenerCount() === mainCount);
    for (const l of childDoc.listeners()) assert.equal(l.passive, true);

    const events = [], off = Sensors.onDragPause(ev => events.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    makePointer(childDoc, env.childCanvas).drag(env.clock, {id: 7, x1: 30, pauseMs: 105});
    assert.deepEqual([events[0]?.type, events[0]?.consumer, env.timingRecords[0]?.ms], ["pause", "precommit-drc", 105]);

    hostDocs.detach(childDoc);
    assert.deepEqual([childDoc.listenerCount(), childWin.listenerCount(), env.doc.listenerCount()], [0, 0, mainCount]);
    hostDocs.attach(childDoc); Sensors.detach();
    assert.deepEqual(
      [childDoc.listenerCount(), childWin.listenerCount(), env.doc.listenerCount(), env.win.listenerCount(), hostDocs.listenerCount(), Sensors.activeTimerCount()],
      [0, 0, 0, 0, 0, 0]
    );
    Sensors.attach(env.host, {doc: env.doc, win: env.win}); assert.equal(hostDocs.listenerCount(), 0); off();
  });
});

test("4. WaffleAdaptive.cacheRanker keeps hot pair over one-offs, breaks ties by LRU, respects prewarm & forget", () => {
  const storage = makeStorage(), prefsMap = new Map();
  let now = 1_700_000_000_000;
  withGlobals({localStorage: storage, WafflePrefs: {get: k => prefsMap.get(k)}, navigator: {webdriver: false}}, () => {
    Adaptive._resetMemory(); Adaptive.setTestEnabled(null); Adaptive.setClock(() => now);
    const ranker = Adaptive.cacheRanker("palette-warm");
    assert.ok(ranker.scope === "palette-warm" && Object.isFrozen(ranker) && Adaptive.activeTimerCount() === 0);

    const [A, B, C, D] = ["doc-A", "doc-B", "doc-C", "doc-D"].map(id => ({id})), keyOf = e => e.id;
    assert.deepEqual([ranker.pickVictim([A, B, C, D], keyOf), ranker.pickVictim([A], keyOf), ranker.pickVictim([], keyOf)], [A, A, undefined]);
    times(6, () => { now += 1000; assert.equal(ranker.touch("doc-A"), true); now += 1000; assert.equal(ranker.touch("doc-B"), true); });
    now += 1000; assert.equal(ranker.touch("doc-C"), true); now += 1000; assert.equal(ranker.touch("doc-D"), true);
    assert.ok(ranker.score("doc-A") > ranker.score("doc-C") && ranker.score("doc-B") > ranker.score("doc-D"));

    const map = new Map([["doc-A", A], ["doc-B", B], ["doc-C", C], ["doc-D", D]]);
    assert.deepEqual([ranker.pickVictim([A, B, C, D], keyOf), ranker.pickVictim(map.values(), keyOf), ranker.pickVictim(["doc-A", "doc-B", "doc-C", "doc-D"])], [C, C, "doc-C"]);
    const tie = Adaptive.cacheRanker("tie-test"); tie.touch("X", now); tie.touch("Y", now);
    assert.deepEqual([tie.score("X", now), tie.pickVictim(["X", "Y"], null, now), tie.pickVictim(["Y", "X"], null, now)], [tie.score("Y", now), "X", "Y"]);

    prefsMap.set("adaptive.prewarm", false);
    assert.deepEqual(
      [Adaptive.enabled("prewarm"), ranker.score("doc-A"), ranker.touch("doc-E"), ranker.pickVictim([A, B, C, D], keyOf), ranker.pickVictim(map.values(), keyOf)],
      [false, 0, false, A, A]
    );
    prefsMap.set("adaptive.prewarm", true);
    assert.deepEqual([ranker.score("doc-E"), ranker.pickVictim([A, B, C, D], keyOf)], [0, C]);
    assert.deepEqual([ranker.forget("doc-A"), ranker.forget("doc-nonexistent"), ranker.score("doc-A"), ranker.pickVictim([A, B, C, D], keyOf)], [true, false, 0, A]);
    assert.deepEqual([ranker.touch(A), ranker.score(A)], [false, 0]);

    Adaptive.clear("timing"); assert.ok(ranker.score("doc-B") > 0);
    Adaptive.clear("all"); assert.deepEqual([ranker.score("doc-B"), ranker.size()], [0, 0]);
    const custom = Adaptive.cacheRanker("  custom-scope  ", {maxEntries: 2, halfLifeMs: 1000});
    assert.equal(custom.scope, "custom-scope");
    for (const k of ["k1", "k2", "k3"]) custom.touch(k, now);
    assert.deepEqual([custom.size(), custom.score("k1", now)], [2, 0]);
    assert.ok(custom.score("k3", now) > custom.score("k3", now + 4000) && custom.score("k3", now + 4000) > 0);
    custom.clear();
    assert.deepEqual([custom.size(), custom.score("k3", now), storage.writeCount(), Adaptive.activeTimerCount()], [0, 0, 0, 0]);
  });
});

test("5. adaptive-sensors.js dispatches waffle-adaptive-sensors-ready on globalThis", () => {
  const sensorsPath = require.resolve(path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js"));
  const prevCache = require.cache[sensorsPath], prevGlobal = globalThis.WaffleAdaptiveSensors, dispatched = [];
  let definedAtDispatch = false;
  try {
    withGlobals({
      Event: function FakeEvent(type) { this.type = type; },
      dispatchEvent(ev) { dispatched.push(ev?.type); definedAtDispatch = Boolean(globalThis.WaffleAdaptiveSensors?.onDragPause); },
    }, () => { delete require.cache[sensorsPath]; assert.equal(typeof require(sensorsPath).onDragPause, "function"); });
  } finally {
    if (prevCache) require.cache[sensorsPath] = prevCache; else delete require.cache[sensorsPath];
    globalThis.WaffleAdaptiveSensors = prevGlobal;
  }
  assert.deepEqual([dispatched, definedAtDispatch], [["waffle-adaptive-sensors-ready"], true]);
});

test("6. early-firing setTimeout (0.5ms short) fires once with zero spin and clamps re-arm delay >= 1ms", () => {
  const env = makeEnv({thresholds: {"precommit-drc": 80, "pour-refill": 180}}), armed = [];
  let t = 1000, seq = 0, totalArmed = 0;
  const customClock = {
    now: () => t,
    setTimeout(fn, ms) { const id = ++seq; totalArmed++; armed.push({id, fn, delay: ms}); return id; },
    clearTimeout(id) { const i = armed.findIndex(e => e.id === id); if (i >= 0) armed.splice(i, 1); },
  };
  withGlobals({WaffleAdaptive: env.fakeAdaptive}, () => {
    Sensors.setClock(customClock); Sensors.attach(env.host, {doc: env.doc, win: env.win});
    const drcEv = [], pourEv = [], off1 = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    env.pointer.drag(env.clock, {id: 1, x1: 30, end: null}); assert.deepEqual([armed.length, armed[0].delay], [1, 80]);
    t = 1079.5; armed.shift().fn();
    assert.deepEqual([drcEv.length, drcEv[0]?.type, armed.length, Sensors.activeTimerCount(), totalArmed], [1, "pause", 0, 0, 1]);
    env.pointer.up(1, 30, 0);

    const off2 = Sensors.onDragPause(ev => pourEv.push(ev), {consumer: "pour-refill", fallbackMs: 180});
    drcEv.length = 0; t = 2000; env.pointer.drag(env.clock, {id: 2, x1: 30, end: null});
    t = 2078.7; armed.shift().fn(); assert.deepEqual([drcEv.length, armed.length, armed[0]?.delay], [0, 1, 2]);
    t = 2079.5; armed.shift().fn(); assert.deepEqual([drcEv.length, pourEv.length, armed.length, armed[0]?.delay], [1, 0, 1, 101]);
    off1(); off2(); assert.equal(Sensors.activeTimerCount(), 0);
  });
});

test("7. WafflePower.onChange idle cancels armed prewarmToken & drag; noteTool while detached arms 0 timers", () => {
  const env = makeEnv(), power = makeMockPower(false), idle = makeMockIdle(), lazy = makeMockLazy();
  env.setPredictions([{state: "pcb:route", prob: 0.8, samples: 10}]);
  withGlobals({WaffleAdaptive: env.fakeAdaptive, WafflePower: power, WaffleIdle: idle, WaffleLazy: lazy}, () => {
    Sensors.setClock(env.clock);
    Sensors.noteTool("move-object", "pcb"); Sensors.noteAction("drc");
    assert.deepEqual([Sensors.activeTimerCount(), idle.pendingCount()], [0, 0]);
    Sensors.attach(env.host, {doc: env.doc, win: env.win}); assert.equal(power.listenerCount(), 1);
    const offDrag = Sensors.onDragPause(() => {}, {consumer: "precommit-drc", fallbackMs: 80});
    Sensors.noteTool("select", "pcb"); env.pointer.drag(env.clock, {id: 1, x1: 30, end: null});
    assert.deepEqual([Sensors.activeTimerCount(), idle.pendingCount()], [2, 1]);
    power.setIdle(true);
    assert.deepEqual([Sensors.activeTimerCount(), idle.pendingCount(), env.clock.pendingCount(), lazy.prefetched.length], [0, 0, 0, 0]);
    Sensors.detach(); assert.equal(power.listenerCount(), 0);
    power.setIdleSilent(false); Sensors.noteTool("route", "pcb");
    assert.deepEqual([Sensors.activeTimerCount(), idle.pendingCount()], [0, 0]); offDrag();
  });
});

test("8. re-entrant detach() in listener 1 aborts listener 2 of the same consumer on commit and cancel", () => {
  for (const [evType, endFn] of [["commit", p => p.up(1, 30, 0)], ["cancel", p => p.cancel(1)]]) {
    withAttached({thresholds: {"precommit-drc": 80}}, env => {
      const seen1 = [], seen2 = [];
      const off1 = Sensors.onDragPause(ev => { seen1.push(ev.type); if (ev.type === evType) Sensors.detach(); }, {consumer: "precommit-drc", fallbackMs: 80});
      const off2 = Sensors.onDragPause(ev => seen2.push(ev.type), {consumer: "precommit-drc", fallbackMs: 80});
      env.pointer.drag(env.clock, {id: 1, x1: 30, pauseMs: 80, end: null});
      env.clock.advance(20); endFn(env.pointer);
      assert.deepEqual([seen1, seen2, Sensors.activeTimerCount(), env.doc.listenerCount()], [["pause", evType], ["pause"], 0, 0]);
      off1(); off2();
    });
    Sensors._reset();
  }
});

test("9. mid-drag unsubscribe/re-subscribe, drag-ended cancellation, and setClock timer cleanup", () => {
  withAttached({thresholds: {"precommit-drc": 80, "pour-refill": 120}}, env => {
    const drcEv = [], pourEv = [], off1 = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    env.pointer.drag(env.clock, {id: 1, x1: 30, end: null});
    env.clock.advance(30); off1(); assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    const off2 = Sensors.onDragPause(ev => pourEv.push(ev), {consumer: "pour-refill", fallbackMs: 120});
    assert.deepEqual([Sensors.activeTimerCount(), env.clock.lastDelay()], [1, 90]);
    const off1Again = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    assert.equal(env.clock.lastDelay(), 50);
    env.clock.advance(50); assert.deepEqual([drcEv[0]?.type, pourEv.length], ["pause", 0]);
    env.clock.advance(40); assert.deepEqual([pourEv[0]?.type, Sensors.activeTimerCount()], ["pause", 0]);
    env.pointer.up(1, 30, 0); off2(); off1Again();
  });
  Sensors._reset();
  withAttached({thresholds: {"precommit-drc": 80, "pour-refill": 180}}, env => {
    const drcEv = [], pourEv = [];
    const off1 = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    const off2 = Sensors.onDragPause(ev => pourEv.push(ev), {consumer: "pour-refill", fallbackMs: 180});
    env.pointer.drag(env.clock, {id: 2, x1: 30, pauseMs: 80, end: null});
    env.state.drag = null; env.clock.advance(100);
    assert.deepEqual([drcEv[1]?.type, drcEv[1]?.outcome, drcEv[1]?.reason, pourEv.length, Sensors.activeTimerCount()], ["cancel", "miss", "drag-ended", 0, 0]);
    off1(); off2();
  });
  Sensors._reset();
  withAttached({thresholds: {"precommit-drc": 80}}, env => {
    const off = Sensors.onDragPause(ev => { if (ev.type === "reset") env.state.drag = null; }, {consumer: "precommit-drc", fallbackMs: 80});
    env.pointer.drag(env.clock, {id: 3, x1: 30, pauseMs: 80, end: null}); env.pointer.move(3, 60, 0);
    assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    env.state.drag = {kind: "move", before: {items: [{id: "U1"}]}};
    env.pointer.drag(env.clock, {id: 4, x1: 30, end: null}); assert.equal(env.clock.pendingCount(), 1);
    Sensors.setClock(makeClock(5000)); assert.deepEqual([env.clock.pendingCount(), Sensors.activeTimerCount()], [0, 0]); off();
  });
});

test("10. unrelated torn-off window detach does not cancel main drag; attachedDoc detach reassigns/clears", () => {
  const env = makeEnv({thresholds: {"precommit-drc": 80}}), childWin = makeEventTarget(), childDoc = makeDoc(childWin);
  const hostDocs = makeMockHostDocuments([env.doc]), idle = makeMockIdle(), lazy = makeMockLazy();
  env.setPredictions([{state: "pcb:route", prob: 0.8, samples: 10}]);
  withGlobals({document: env.doc, WaffleHostDocuments: hostDocs, WaffleAdaptive: env.fakeAdaptive, WaffleIdle: idle, WaffleLazy: lazy}, () => {
    Sensors.setClock(env.clock); Sensors.attach(env.host); hostDocs.attach(childDoc);
    const events = [], off = Sensors.onDragPause(ev => events.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    env.pointer.drag(env.clock, {id: 1, x1: 30, end: null}); hostDocs.detach(childDoc);
    assert.equal(Sensors.activeTimerCount(), 1);
    env.clock.advance(80); assert.equal(events[0]?.type, "pause");
    env.clock.advance(20); env.pointer.up(1, 30, 0);
    assert.deepEqual([events[1]?.type, events[1]?.outcome], ["commit", "hit"]);

    events.length = 0; hostDocs.attach(childDoc);
    makePointer(childDoc, env.childCanvas).drag(env.clock, {id: 2, x1: 30, pauseMs: 80, end: null});
    hostDocs.detach(childDoc);
    assert.deepEqual([events[1]?.type, events[1]?.outcome, events[1]?.reason], ["cancel", "miss", "detach"]);

    hostDocs.attach(childDoc); env.doc.hidden = true; env.doc.visibilityState = "hidden"; hostDocs.detach(env.doc);
    assert.deepEqual([env.doc.listenerCount(), env.win.listenerCount()], [0, 0]);
    Sensors.noteTool("select", "pcb"); assert.equal(idle.pendingCount(), 1);
    childDoc.hidden = true; childDoc.visibilityState = "hidden"; childDoc.dispatch("visibilitychange");
    assert.equal(idle.pendingCount(), 0);
    hostDocs.detach(childDoc); assert.deepEqual([childDoc.listenerCount(), childWin.listenerCount()], [0, 0]); off();
  });
});

test("11. move-end before pointerup emits cancel/miss and NO subsequent commit/hit", () => {
  withAttached({thresholds: {"precommit-drc": 80}}, env => {
    const p = env.pointer, events = [], off = Sensors.onDragPause(ev => events.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    p.drag(env.clock, {id: 1, x1: 30, pauseMs: 80, end: null});
    env.state.drag = null; env.host.emit("move-end");
    assert.deepEqual([events[1]?.type, events[1]?.outcome, events[1]?.reason, Sensors.activeTimerCount()], ["cancel", "miss", "move-end", 0]);
    env.clock.advance(30); p.up(1, 30, 0);
    assert.deepEqual([events.length, env.timingRecords.length], [2, 0]);

    events.length = 0; env.state.drag = {kind: "move", before: {items: [{id: "U1"}]}};
    p.drag(env.clock, {id: 2, x1: 30, pauseMs: 105}); env.state.drag = null; env.host.emit("move-end");
    assert.deepEqual([events[1]?.type, events[1]?.outcome, env.timingRecords.length, env.timingRecords[0]?.ms], ["commit", "hit", 1, 105]);
    off();
  });
});

test("12. cacheRanker maxEntries clamp [1,256], pickVictim('abc') === null, and speculate hidden-doc fallback", async () => {
  const hiddenDoc = {hidden: true, visibilityState: "hidden"};
  let now = 1_700_000_000_000;
  await withGlobals({localStorage: makeStorage(), navigator: {webdriver: false}, WafflePower: undefined, document: hiddenDoc}, async () => {
    Adaptive._resetMemory(); Adaptive.setTestEnabled(null); Adaptive.setClock(() => now);
    const big = Adaptive.cacheRanker("clamp-high", {maxEntries: 1000});
    times(300, i => big.touch(`k-${i}`, now + i));
    assert.equal(big.size(), 256);
    for (const [scope, cap] of [["clamp-zero", 0], ["clamp-neg", -10]]) {
      const r = Adaptive.cacheRanker(scope, {maxEntries: cap}); r.touch("a", now); r.touch("b", now + 1); assert.equal(r.size(), 1);
    }
    for (const bad of ["abc", "", null, undefined, 42]) assert.strictEqual(big.pickVictim(bad), null);

    let ranBg = false;
    const skipped = Adaptive.speculate({channel: "hidden-fallback", run() { ranBg = true; return 1; }});
    assert.deepEqual([skipped.skipped, skipped.reason, ranBg], [true, "power-idle", false]);
    const imm = Adaptive.speculate({channel: "hidden-immediate", priority: "immediate", run: () => 99});
    assert.deepEqual([imm.skipped, await imm.promise], [undefined, 99]);
    hiddenDoc.hidden = false; hiddenDoc.visibilityState = "visible";
    const bg = Adaptive.speculate({channel: "visible-fallback", run: () => 77});
    assert.deepEqual([bg.skipped, await bg.promise], [undefined, 77]);
  });
});

test("13. power-idle & hidden-doc moves and mid-drag onDragPause arm 0 timers", () => {
  const power = makeMockPower(true);
  withAttached({thresholds: {"precommit-drc": 80, "pour-refill": 120}}, env => {
    const drcEv = [], off1 = Sensors.onDragPause(ev => drcEv.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    for (const [id, setup] of [
      [1, () => power.setIdleSilent(true)],
      [2, () => { power.setIdleSilent(false); env.doc.hidden = true; env.doc.visibilityState = "hidden"; }],
      [3, () => { env.doc.hidden = false; env.doc.visibilityState = "hidden"; }],
    ]) {
      setup(); env.pointer.drag(env.clock, {id, x1: 30 + id * 5, end: null});
      assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
      if (id <= 2) {
        const offMid = Sensors.onDragPause(() => {}, {consumer: "pour-refill", fallbackMs: 120});
        assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
        offMid();
      }
      env.pointer.up(id, 30 + id * 5, 0);
    }
    env.doc.visibilityState = "visible";
    env.pointer.drag(env.clock, {id: 4, x1: 40, pauseMs: 80}); assert.equal(drcEv[0]?.type, "pause"); off1();
  }, {WafflePower: power});
});

test("14. ref-counted shared-window blur/pagehide survives docA detach; cross-window blur does not cancel win2 drag", () => {
  const env = makeEnv({thresholds: {"precommit-drc": 80}}), docB = makeDoc(env.win), win2 = makeEventTarget(), doc2 = makeDoc(win2);
  const canvasB = {tagName: "CANVAS", id: "docB-canvas"};
  env.state.panes = [{canvas: env.canvas, active: true}, {canvas: canvasB, active: false}, {canvas: env.childCanvas, active: false}];
  const hostDocs = makeMockHostDocuments([env.doc]), idle = makeMockIdle(), lazy = makeMockLazy();
  env.setPredictions([{to: "pcb:route", prob: 0.8, count: 10}]);

  withGlobals({document: env.doc, WaffleHostDocuments: hostDocs, WaffleAdaptive: env.fakeAdaptive, WaffleIdle: idle, WaffleLazy: lazy}, () => {
    Sensors.setClock(env.clock); Sensors.attach(env.host); assert.equal(env.win.listenerCount(), 2);
    hostDocs.attach(docB); assert.equal(env.win.listenerCount(), 2);
    hostDocs.attach(doc2); assert.equal(win2.listenerCount(), 2);
    hostDocs.detach(env.doc); assert.deepEqual([env.doc.listenerCount(), env.win.listenerCount()], [0, 2]);

    const events = [], off = Sensors.onDragPause(ev => events.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    const pB = makePointer(docB, canvasB), p2 = makePointer(doc2, env.childCanvas);
    pB.drag(env.clock, {id: 1, x1: 30, pauseMs: 80, end: null}); env.win.dispatch("blur");
    assert.deepEqual([events[1]?.type, events[1]?.reason], ["cancel", "blur"]);

    events.length = 0; Sensors.noteTool("select", "pcb"); pB.drag(env.clock, {id: 2, x1: 30, end: null});
    assert.equal(Sensors.activeTimerCount(), 2); env.win.dispatch("pagehide");
    assert.deepEqual([Sensors.activeTimerCount(), idle.pendingCount()], [0, 0]);

    events.length = 0; Sensors.noteTool("place", "pcb"); p2.drag(env.clock, {id: 3, x1: 30, end: null});
    env.win.dispatch("blur"); assert.deepEqual([idle.pendingCount(), Sensors.activeTimerCount()], [0, 1]);
    env.clock.advance(80); assert.equal(events[0]?.type, "pause");
    env.clock.advance(20); p2.up(3, 30, 0); assert.deepEqual([events[1]?.type, events[1]?.outcome], ["commit", "hit"]);

    events.length = 0; Sensors.noteTool("route", "pcb"); p2.drag(env.clock, {id: 4, x1: 30, end: null});
    win2.dispatch("blur"); assert.deepEqual([idle.pendingCount(), Sensors.activeTimerCount()], [1, 1]);
    hostDocs.detach(docB); assert.equal(env.win.listenerCount(), 0);
    hostDocs.detach(doc2); assert.equal(win2.listenerCount(), 0); off();
  });
});

test("15. setClock() resets dragState so post-switch pointerup/move emits nothing", () => {
  withAttached({thresholds: {"precommit-drc": 80}}, env => {
    const p = env.pointer, events = [], off = Sensors.onDragPause(ev => events.push(ev), {consumer: "precommit-drc", fallbackMs: 80});
    p.drag(env.clock, {id: 1, x1: 30, pauseMs: 80, end: null}); assert.equal(events[0]?.type, "pause");
    const nextClock = makeClock(100); Sensors.setClock(nextClock);
    assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    p.move(1, 60, 0); p.up(1, 60, 0);
    assert.deepEqual([events.length, env.timingRecords.length, Sensors.activeTimerCount(), nextClock.pendingCount()], [1, 0, 0, 0]);
    p.drag(nextClock, {id: 2, x1: 30, pauseMs: 105});
    assert.deepEqual([events[1]?.type, env.timingRecords.length, env.timingRecords[0]?.ms], ["pause", 1, 105]); off();
  });
});

require("../support/async-suite.cjs")(run);
