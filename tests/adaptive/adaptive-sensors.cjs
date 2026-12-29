"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  makeClock, makeMockPower, makeMockIdle, makeMockLazy, makeSensorEnv, withGlobals, times,
} = require("../support/adaptive-harness.cjs");

const MODULE_PATH = path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js");
const Sensors = require(MODULE_PATH);
const MOVE_DRAG = {kind: "move", before: {items: []}};

function withEnv(opts, fn) {
  const env = makeSensorEnv(opts), idle = makeMockIdle(), power = makeMockPower(false);
  const lazy = makeMockLazy({loaded: opts.loaded, pending: opts.pending});
  return withGlobals({WaffleAdaptive: env.fakeAdaptive, WaffleIdle: idle, WafflePower: power, WaffleLazy: lazy}, () => {
    Sensors._reset(); Sensors.setClock(env.clock); Sensors.attach(env.host, {doc: env.doc, win: env.win});
    try {
      return fn({
        ...env, idle, power, lazy, prefetched: lazy.prefetched, loaded: lazy.loaded, pending: lazy.pendingSet,
        setPowerIdle: v => power.setIdleSilent(v), idleStats: () => idle.stats(), flushIdle: () => idle.flush(),
      });
    } finally { Sensors._reset(); }
  });
}

let passed = 0;
function test(name, fn) { try { fn(); passed++; } catch (err) { console.error("FAIL:", name); throw err; } }

test("1. drag pause-before-release measures now - lastMoveAt and filters jitter/clicks/cancels", () => {
  withEnv({tool: "select", startMs: 1000, drag: MOVE_DRAG}, env => {
    const p = env.pointer;
    p.down(1, 100, 100); env.clock.advance(50); p.move(1, 140, 100);
    env.clock.advance(100); p.move(1, 141, 101); // <2px jitter must not reset lastMoveAt
    env.clock.advance(80); p.up(1, 141, 101);
    assert.deepEqual(env.timingRecords, [{key: "drag.pause", ms: 180, ctx: {tool: "select", pointerType: "mouse"}}]);

    p.drag(env.clock, {id: 2, x0: 200, y0: 200, x1: 201, y1: 201, moveMs: 40, pauseMs: 120, pointerType: "pen"});
    for (const [id, abort] of [[3, () => p.cancel(3)], [4, () => env.win.dispatch("blur")], [5, () => env.doc.dispatch("lostpointercapture", {target: env.canvas, pointerId: 5})]]) {
      p.drag(env.clock, {id, x0: 10, y0: 10, x1: 60, y1: 10, moveMs: 20, pauseMs: 150, end: null, pointerType: id === 3 ? "touch" : "mouse"});
      abort(); p.up(id, 60, 10);
    }
    p.drag(env.clock, {id: 6, x1: 50, pauseMs: 100, target: {tagName: "BUTTON"}});
    p.drag(env.clock, {id: 7, x1: 50, pauseMs: 100, button: 2});
    assert.equal(env.timingRecords.length, 1);

    p.drag(env.clock, {id: 8, x1: 30, moveMs: 10, pauseMs: 95, target: env.secondaryCanvas, pointerType: "pen"});
    assert.deepEqual([env.timingRecords.length, env.timingRecords[1].ms, env.timingRecords[1].ctx.pointerType], [2, 95, "pen"]);
  });
});

test("2. zero timers ever armed during drag when no onDragPause subscriber is registered", () => {
  withEnv({tool: "move-object", startMs: 1000, drag: MOVE_DRAG}, env => {
    env.pointer.down(1, 0, 0);
    times(10, i => {
      env.clock.advance(16); env.pointer.move(1, (i + 1) * 10, 0);
      assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    });
    env.clock.advance(300); env.pointer.up(1, 100, 0);
    assert.deepEqual([env.clock.armedTotal(), Sensors.activeTimerCount(), env.timingRecords[0].ms], [0, 0, 300]);
  });
});

test("3. onDragPause fires once at threshold, resets on move, cancels on up/cancel/blur/hidden", () => {
  withEnv({tool: "select", estimateMs: 120, startMs: 1000, drag: MOVE_DRAG}, env => {
    const p = env.pointer, events = [], off = Sensors.onDragPause(ev => events.push(ev));
    p.down(1, 0, 0); assert.equal(Sensors.activeTimerCount(), 0);
    env.clock.advance(10); p.move(1, 20, 0); assert.equal(Sensors.activeTimerCount(), 1);
    env.clock.advance(80); assert.equal(events.length, 0);
    p.move(1, 40, 0); env.clock.advance(100); assert.equal(events.length, 0);
    env.clock.advance(20);
    assert.deepEqual([events.length, events[0].type, events[0].thresholdMs, Sensors.activeTimerCount()], [1, "pause", 120, 0]);
    env.clock.advance(500); assert.equal(events.length, 1);
    p.up(1, 40, 0);
    assert.deepEqual([events[1].type, events[1].outcome, events[1].leadMs, events[1].pauseMs], ["commit", "hit", 500, 620]);

    events.length = 0; p.drag(env.clock, {id: 2, x1: 30, moveMs: 10, pauseMs: 50});
    assert.deepEqual([Sensors.activeTimerCount(), events.length, events[0].type, events[0].outcome, events[0].pauseMs], [0, 1, "commit", "late", 50]);

    events.length = 0; p.drag(env.clock, {id: 3, x1: 25, pauseMs: 120, end: null});
    p.move(3, 50, 0);
    assert.deepEqual([events[0].type, events[1].type, events[1].outcome, Sensors.activeTimerCount()], ["pause", "reset", "miss", 1]);
    p.cancel(3); assert.equal(Sensors.activeTimerCount(), 0);

    events.length = 0; p.drag(env.clock, {id: 4, x1: 25, pauseMs: 120, end: null});
    env.win.dispatch("blur");
    assert.deepEqual([Sensors.activeTimerCount(), events[1].type, events[1].outcome, events[1].reason], [0, "cancel", "miss", "blur"]);

    events.length = 0; p.drag(env.clock, {id: 5, x1: 25, end: null});
    env.doc.hidden = true; env.doc.visibilityState = "hidden"; env.doc.dispatch("visibilitychange");
    assert.equal(Sensors.activeTimerCount(), 0);
    env.clock.advance(500); assert.equal(events.length, 0);
    env.doc.hidden = false; env.doc.visibilityState = "visible";

    p.drag(env.clock, {id: 9, x1: 30, end: null}); env.host.emit("move-end");
    assert.equal(Sensors.activeTimerCount(), 0);

    for (const [id, est, clamped] of [[6, 10, 40], [7, 5000, 1200]]) {
      env.setEstimateMs(est);
      p.drag(env.clock, {id, x1: 20, end: null});
      assert.equal(env.clock.lastDelay(), clamped);
      if (id === 6) p.up(id, 20, 0);
    }
    off();
    assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
  });
});

test("4. pointerVelocity and stillMs compute accurate px/ms and decay to 0 when stale with 0 timers", () => {
  withEnv({startMs: 5000}, env => {
    assert.deepEqual([Sensors.pointerVelocity(), Sensors.stillMs(), Sensors.lastPointerType()], [0, 0, "mouse"]);
    env.doc.dispatch("pointermove", {pointerType: "pen", clientX: 0, clientY: 0});
    assert.deepEqual([Sensors.pointerVelocity(), Sensors.stillMs(), Sensors.lastPointerType()], [0, 0, "pen"]);
    env.clock.advance(10); env.doc.dispatch("pointermove", {pointerType: "pen", clientX: 15, clientY: 0});
    assert.ok(Math.abs(Sensors.pointerVelocity() - 1.5) < 1e-9 && Sensors.stillMs() === 0);
    env.clock.advance(20); env.doc.dispatch("pointermove", {pointerType: "touch", clientX: 15, clientY: 20});
    assert.ok(Math.abs(Sensors.pointerVelocity() - 35 / 30) < 1e-9 && Sensors.lastPointerType() === "touch");
    env.clock.advance(100);
    assert.ok(Math.abs(Sensors.pointerVelocity() - 35 / 30) < 1e-9 && Sensors.stillMs() === 100);
    assert.deepEqual([Sensors.stillMs(5080), Sensors.pointerVelocity(5200)], [50, 0]);
    env.clock.advance(60); assert.deepEqual([Sensors.pointerVelocity(), Sensors.stillMs()], [0, 160]);
    env.clock.advance(500); env.doc.dispatch("pointermove", {pointerType: "mouse", clientX: 100, clientY: 100});
    env.clock.advance(20); env.doc.dispatch("pointermove", {pointerType: "mouse", clientX: 140, clientY: 100});
    assert.ok(Math.abs(Sensors.pointerVelocity() - 2.0) < 1e-9 && env.clock.armedTotal() === 0 && Sensors.activeTimerCount() === 0);
  });
});

test("5. transitions record Markov steps, trigger one-shot prewarm, respect WafflePower.idle, clear timers", () => {
  withEnv({tool: "select", docKind: "pcb"}, env => {
    env.setPredictions((state, q) => {
      assert.deepEqual([q.minProb, q.minSamples], [0.30, 4]);
      if (state === "pcb:route") return [{state: "pcb:route-diffpair", prob: 0.55, samples: 10}, {state: "drc", prob: 0.35, samples: 6}];
      if (state === "schematic:select") return [{state: "schematic:route", prob: 0.70, samples: 8}];
      return [];
    });
    assert.equal(Sensors.activeTimerCount(), 0);
    Sensors.noteTool("route", "pcb");
    assert.deepEqual(env.transitionRecords, [{prev: "pcb:select", next: "pcb:route"}]);
    assert.equal(Sensors.activeTimerCount(), 1);
    env.flushIdle();
    assert.deepEqual([env.prefetched, Sensors.activeTimerCount()], [[["WaffleRouter", "WaffleDRC"]], 0]);

    Sensors.noteTool("route", "pcb"); assert.equal(env.transitionRecords.length, 1);
    env.loaded.add("WaffleRouter"); env.pending.add("WaffleDRC");
    Sensors.noteAction("drc"); Sensors.noteTool("route", "pcb");
    assert.equal(Sensors.activeTimerCount(), 0);
    env.pending.delete("WaffleDRC");
    Sensors.noteAction("drc"); Sensors.noteTool("route", "pcb");
    assert.equal(Sensors.activeTimerCount(), 1);
    env.flushIdle(); assert.deepEqual(env.prefetched[1], ["WaffleDRC"]);

    env.setPowerIdle(true); env.state.docKind = "schematic"; env.state.tool = "select"; env.host.emit("document");
    assert.deepEqual([env.transitionRecords[5], Sensors.activeTimerCount(), env.idleStats().scheduled], [{prev: "pcb:route", next: "schematic:select"}, 0, 2]);

    env.setPowerIdle(false);
    env.state.docKind = "pcb"; env.host.emit("document");
    env.state.docKind = "schematic"; env.host.emit("document");
    assert.equal(Sensors.activeTimerCount(), 1);
    Sensors.detach();
    assert.deepEqual([Sensors.activeTimerCount(), env.idleStats().pending, env.doc.listenerCount(), env.win.listenerCount(), env.host.listenerCount()], [0, 0, 0, 0, 0]);
    const before = env.prefetched.length; env.flushIdle();
    assert.equal(env.prefetched.length, before);
  });
});

test("5b. prewarm respects WaffleAdaptive.enabled('prewarm') === false and replaces prior pending prewarm", () => {
  withEnv({tool: "select", docKind: "pcb", prewarmEnabled: false}, env => {
    env.setPredictions([{state: "pcb:route", prob: 0.8, samples: 12}]);
    Sensors.noteTool("move-object", "pcb"); assert.equal(Sensors.activeTimerCount(), 0);
    env.setPrewarmEnabled(true);
    Sensors.noteTool("select", "pcb"); assert.equal(Sensors.activeTimerCount(), 1);
    Sensors.noteTool("place", "pcb"); assert.deepEqual([Sensors.activeTimerCount(), env.idleStats().cancelled], [1, 1]);
    env.doc.hidden = true; env.doc.visibilityState = "hidden"; env.doc.dispatch("visibilitychange");
    assert.deepEqual([Sensors.activeTimerCount(), env.idleStats().pending], [0, 0]);
  });
});

test("6. quick-undo within 2000ms of noteAccept records quickUndo; undo after 2500ms does not", () => {
  withEnv({startMs: 10000}, env => {
    Sensors.noteAccept("route-suggest", "pcb:route"); env.clock.advance(1200); Sensors.noteAction("undo"); Sensors.noteAction("undo");
    assert.deepEqual(env.suppressionRecords, [{channel: "route-suggest", ctx: "pcb:route", signal: "quickUndo"}]);
    Sensors.noteAccept("route-suggest", {tool: "route", bogusObj: {ref: "dropped"}});
    env.clock.advance(2000); env.host.emit("change", {source: "undo"});
    assert.deepEqual(env.suppressionRecords[1], {channel: "route-suggest", ctx: "", signal: "quickUndo"});
    Sensors.noteAccept("route-suggest", "pcb:route"); env.clock.advance(2500); Sensors.noteAction("undo");
    assert.equal(env.suppressionRecords.length, 2);
  });
});

test("8. noteAccept preserves string ctx ('pcb:hover') verbatim on quickUndo", () => {
  withEnv({startMs: 20000}, env => {
    for (const [ctx, exp] of [["pcb:hover", "pcb:hover"], ["  " + "a".repeat(80) + "  ", "a".repeat(64)], [null, ""]]) {
      Sensors.noteAccept("route-suggest", ctx); env.clock.advance(100); Sensors.noteAction("undo");
      assert.deepEqual(env.suppressionRecords.at(-1), {channel: "route-suggest", ctx: exp, signal: "quickUndo"});
    }
  });
});

test("9. pointer drag with host.drag() === null neither records drag.pause nor emits spurious late commit", () => {
  withEnv({tool: "select", estimateMs: 120, startMs: 3000, drag: null}, env => {
    const ev = [], off = Sensors.onDragPause(e => ev.push(e));
    env.pointer.drag(env.clock, {id: 1, x1: 50, moveMs: 20, pauseMs: 180});
    assert.deepEqual([env.timingRecords.length, ev.length, env.estimateCount(), Sensors.activeTimerCount()], [0, 0, 0, 0]);
    off();
  });
  withEnv({tool: "select", startMs: 4000, omitHostDrag: true}, env => {
    const ev = [], off = Sensors.onDragPause(e => ev.push(e));
    env.pointer.drag(env.clock, {id: 1, x1: 40, moveMs: 20, pauseMs: 90});
    assert.deepEqual([env.timingRecords.length, env.timingRecords[0].ms, ev.length], [1, 90, 0]);
    off();
  });
});

test("10. timing.estimate is called at most once across 20 moves during a single drag", () => {
  withEnv({tool: "move-object", estimateMs: 135, startMs: 1000, drag: MOVE_DRAG}, env => {
    const p = env.pointer, ev = [], off = Sensors.onDragPause(e => ev.push(e));
    p.down(1, 0, 0); times(20, i => { env.clock.advance(16); p.move(1, (i + 1) * 10, 0); });
    assert.deepEqual([env.estimateCount(), env.clock.lastDelay()], [1, 135]);
    env.clock.advance(135); assert.deepEqual([ev[0]?.type, ev[0]?.thresholdMs], ["pause", 135]);
    p.up(1, 200, 0); assert.equal(env.estimateCount(), 1);
    env.setEstimateMs(180);
    p.down(2, 0, 0); times(5, i => { env.clock.advance(16); p.move(2, (i + 1) * 10, 0); });
    assert.deepEqual([env.estimateCount(), env.clock.lastDelay()], [2, 180]);
    p.up(2, 50, 0); off();
  });
});

test("11. pagehide cancels active drag pause & pending prewarm; WaffleAdaptive clear cancels pending prewarm", () => {
  withEnv({tool: "select", docKind: "pcb", estimateMs: 120, startMs: 1000, drag: MOVE_DRAG}, env => {
    env.setPredictions([{state: "pcb:route", prob: 0.75, samples: 10}]);
    const ev = [], off = Sensors.onDragPause(e => ev.push(e));
    assert.equal(env.win.listeners().find(l => l.type === "pagehide")?.passive, true);
    Sensors.noteTool("move-object", "pcb"); env.pointer.drag(env.clock, {id: 1, x1: 30, end: null});
    assert.equal(Sensors.activeTimerCount(), 2);
    env.win.dispatch("pagehide");
    assert.deepEqual([Sensors.activeTimerCount(), env.idleStats().pending, env.clock.pendingCount()], [0, 0, 0]);
    env.clock.advance(500); env.flushIdle(); assert.deepEqual([ev.length, env.prefetched.length], [0, 0]);

    Sensors.noteTool("place", "pcb");
    assert.deepEqual([Sensors.activeTimerCount(), env.adaptiveListenerCount()], [1, 1]);
    env.emitAdaptiveChange({type: "clear", scope: "all"});
    assert.deepEqual([Sensors.activeTimerCount(), env.idleStats().pending], [0, 0]);
    Sensors.detach();
    assert.deepEqual([env.win.listenerCount(), env.adaptiveListenerCount()], [0, 0]);
    off();
  });
});

test("12. re-entrant detach() inside onDragPause reset and pointerdown restart leaves no TypeError or zombie timers", () => {
  withEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000, drag: MOVE_DRAG}, env => {
    const seen = [], off = Sensors.onDragPause(e => { seen.push(e.type); if (e.type === "reset") Sensors.detach(); });
    env.pointer.drag(env.clock, {id: 1, x1: 20, pauseMs: 100, end: null});
    assert.doesNotThrow(() => env.pointer.move(1, 50, 0));
    assert.deepEqual([seen, Sensors.activeTimerCount(), env.clock.pendingCount(), env.doc.listenerCount()], [["pause", "reset"], 0, 0, 0]);
    off();
  });
  withEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 2000, drag: MOVE_DRAG}, env => {
    const seen = [], off = Sensors.onDragPause(e => { seen.push({type: e.type, reason: e.reason}); if (e.type === "cancel" && e.reason === "restart") Sensors.detach(); });
    env.pointer.drag(env.clock, {id: 1, x1: 25, pauseMs: 100, end: null});
    assert.doesNotThrow(() => env.pointer.down(2, 10, 10));
    assert.deepEqual([seen[1], Sensors.activeTimerCount(), env.clock.pendingCount()], [{type: "cancel", reason: "restart"}, 0, 0]);
    Sensors.attach(env.host, {doc: env.doc, win: env.win});
    env.pointer.up(2, 40, 10);
    assert.deepEqual([env.timingRecords.length, Sensors.activeTimerCount()], [0, 0]);
    off();
  });
});

test("13. box, pan, resize, text, and pre-threshold move (before:null) do NOT record/fire; real move with before DOES", () => {
  withEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000}, env => {
    const p = env.pointer, ev = [], off = Sensors.onDragPause(e => ev.push(e));
    for (const [i, d] of [{kind: "box"}, {kind: "pan"}, {kind: "resize"}, {kind: "text"}, {kind: "move", before: null}].entries()) {
      env.state.drag = d; p.drag(env.clock, {id: i + 1, x1: 40, moveMs: 20, pauseMs: 150});
    }
    assert.deepEqual([env.timingRecords.length, ev.length, env.estimateCount()], [0, 0, 0]);

    env.state.drag = {kind: "move", before: null};
    p.down(10, 0, 0); env.clock.advance(10); p.move(10, 3, 0); assert.equal(Sensors.activeTimerCount(), 0);
    env.state.drag = {kind: "move", before: {items: [{id: "U1"}]}};
    env.clock.advance(10); p.move(10, 25, 0); assert.equal(Sensors.activeTimerCount(), 1);
    env.clock.advance(100); assert.deepEqual([ev[0].type, ev[0].docKind, ev[0].dragKind], ["pause", "pcb", "move"]);
    env.clock.advance(30); p.up(10, 25, 0);
    assert.deepEqual([env.timingRecords[0].ms, ev[1].type, ev[1].outcome, ev[1].docKind, ev[1].dragKind], [130, "commit", "hit", "pcb", "move"]);

    env.state.drag = true; p.drag(env.clock, {id: 11, x1: 30, pauseMs: 60});
    assert.deepEqual([env.timingRecords.length, Sensors.activeTimerCount()], [2, 0]);
    off();
  });
});

test("14. inactive split-pane refreshes tool and docKind when real move drag starts", () => {
  withEnv({tool: "select", docKind: "pcb", estimateMs: 110, startMs: 1000, drag: null}, env => {
    const ev = [], off = Sensors.onDragPause(e => ev.push(e)), t = {target: env.secondaryCanvas};
    env.pointer.down(1, 0, 0, t);
    env.state.docKind = "schematic"; env.state.tool = "move-object"; env.state.drag = {kind: "move", before: {items: [{id: "R1"}]}};
    env.clock.advance(15); env.pointer.move(1, 35, 0, t); env.clock.advance(110);
    assert.deepEqual([ev[0].type, ev[0].tool, ev[0].docKind, ev[0].dragKind], ["pause", "move-object", "schematic", "move"]);
    env.clock.advance(40); env.pointer.up(1, 35, 0, t);
    assert.deepEqual([env.timingRecords[0].ctx, ev[1].type, ev[1].tool, ev[1].docKind], [{tool: "move-object", pointerType: "mouse"}, "commit", "move-object", "schematic"]);
    off();
  });
});

test("15. isDesignCanvas fast-rejects <button> and <div> without calling host.panes()", () => {
  withEnv({tool: "select", docKind: "pcb", startMs: 1000}, env => {
    env.resetHostProbeCalls();
    for (const [i, target] of [{tagName: "BUTTON"}, {tagName: "DIV"}, {tagName: "span"}, null].entries()) env.pointer.down(i + 1, 10, 10, {target});
    assert.deepEqual([env.panesCalls(), env.canvasCalls()], [0, 0]);
    env.pointer.down(5, 10, 10, {target: {tagName: "CANVAS", id: "other"}});
    assert.deepEqual([env.canvasCalls(), env.panesCalls()], [1, 1]);
  });
});

test("16. WebKit buttons === 0 cancels stuck mouse drag cleanly with activeTimerCount === 0", () => {
  withEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000, drag: MOVE_DRAG}, env => {
    const p = env.pointer, ev = [], off = Sensors.onDragPause(e => ev.push(e));
    p.down(1, 0, 0); p.move(1, 30, 0, {buttons: 1}); assert.equal(Sensors.activeTimerCount(), 1);
    env.clock.advance(40); p.move(1, 35, 0, {buttons: 0});
    assert.deepEqual([Sensors.activeTimerCount(), env.clock.pendingCount()], [0, 0]);
    env.clock.advance(300); p.up(1, 35, 0);
    assert.deepEqual([ev.length, env.timingRecords.length], [0, 0]);

    p.drag(env.clock, {id: 2, x1: 30, pauseMs: 100, end: null, buttons: 1});
    p.move(2, 31, 0, {buttons: 0});
    assert.deepEqual([Sensors.activeTimerCount(), ev[1].type, ev[1].outcome, ev[1].reason, ev[1].docKind, ev[1].dragKind], [0, "cancel", "miss", "buttons-up", "pcb", "move"]);
    off();
  });
});

test("17. pick-point is ignored by noteTool; canonical PREWARM_ALLOW prewarms two distinct tools; setClock resets ring/accept", () => {
  withEnv({tool: "select", docKind: "pcb", startMs: 1000}, env => {
    env.setPredictions(state => ({
      "pcb:route": [{state: "pcb:route-diffpair", prob: 0.55, samples: 10}, {state: "drc", prob: 0.40, samples: 8}],
      "pcb:move-object": [{state: "pcb:route-bus", prob: 0.50, samples: 6}, {state: "pcb:pour", prob: 0.45, samples: 6}],
      "schematic:select": [{state: "schematic:sch-auto-wire", prob: 0.60, samples: 6}, {state: "erc", prob: 0.35, samples: 5}],
    }[state] || []));
    Sensors.noteTool("pick-point", "pcb"); Sensors.noteTool("pcb:pick-point", "pcb");
    assert.deepEqual([env.transitionRecords.length, Sensors.activeTimerCount()], [0, 0]);
    Sensors.noteTool("route", "pcb"); env.flushIdle();
    Sensors.noteTool("pick-point", "pcb"); Sensors.noteTool("move-object", "pcb"); env.flushIdle();
    Sensors.noteTool("select", "schematic"); env.flushIdle();
    assert.deepEqual(env.prefetched, [["WaffleRouter", "WaffleDRC"], ["WaffleMultiRoute", "WafflePolygonPour"], ["WaffleWireEdit", "WaffleERCUI"]]);
    assert.deepEqual(env.transitionRecords[1], {prev: "pcb:route", next: "pcb:move-object"});

    env.doc.dispatch("pointermove", {clientX: 0, clientY: 0}); env.clock.advance(10);
    env.doc.dispatch("pointermove", {clientX: 20, clientY: 0});
    assert.ok(Sensors.pointerVelocity() > 0);
    Sensors.noteAccept("route-suggest", "pcb:route");
    Sensors.setClock(makeClock(50));
    assert.deepEqual([Sensors.pointerVelocity(), Sensors.stillMs()], [0, 0]);
    Sensors.noteAction("undo"); assert.equal(env.suppressionRecords.length, 0);
  });
});

test("7. source code complies with zero-idle-CPU and layer_lint rules", () => {
  const src = fs.readFileSync(MODULE_PATH, "utf8");
  for (const re of [/\bsetInterval\b/, /\brequestAnimationFrame\b/, /\.setPointerCapture\b/]) assert.ok(!re.test(src));
  assert.ok(Object.isFrozen(Sensors));
  for (const k of ["attach", "detach", "onDragPause", "pointerVelocity", "stillMs", "lastPointerType", "noteTool", "noteAction", "noteAccept", "activeTimerCount", "setClock", "_reset"]) {
    assert.equal(typeof Sensors[k], "function");
  }
});

console.log(`adaptive-sensors.cjs: ${passed} tests passed`);
