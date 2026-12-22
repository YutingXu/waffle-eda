"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const MODULE_PATH = path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js");
const Sensors = require(MODULE_PATH);

// Lightweight fake EventTarget matching browser capture/removeEventListener semantics
function makeEventTarget() {
  const listeners = [];
  return {
    addEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      const passive = typeof opts === "object" && opts !== null ? !!opts.passive : false;
      listeners.push({type, fn, capture, passive});
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      for (let i = listeners.length - 1; i >= 0; i--) {
        const l = listeners[i];
        if (l.type === type && l.fn === fn && l.capture === capture) {
          listeners.splice(i, 1);
          break;
        }
      }
    },
    dispatch(type, event = {}) {
      const ev = {type, ...event};
      for (const l of [...listeners]) {
        if (l.type === type) l.fn(ev);
      }
    },
    listenerCount() {
      return listeners.length;
    },
    listeners() {
      return [...listeners];
    },
  };
}

// Deterministic fake clock + one-shot timer scheduler
function makeClock(startMs = 1000) {
  let t = startMs;
  let seq = 0;
  let armedTotal = 0;
  const timers = new Map();

  function setTimeoutFake(fn, ms) {
    const id = ++seq;
    armedTotal++;
    timers.set(id, {id, fn, due: t + Math.max(0, ms || 0), delay: ms});
    return id;
  }

  function clearTimeoutFake(id) {
    timers.delete(id);
  }

  function advance(deltaMs) {
    const target = t + deltaMs;
    while (true) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.due <= target && (!next || entry.due < next.due || (entry.due === next.due && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      t = next.due;
      next.fn();
    }
    t = target;
  }

  return {
    now: () => t,
    setNow: v => { t = v; },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    advance,
    pendingCount: () => timers.size,
    armedTotal: () => armedTotal,
    lastDelay: () => {
      let last = null;
      for (const e of timers.values()) last = e.delay;
      return last;
    },
  };
}

function makeEnv(opts = {}) {
  const clock = makeClock(opts.startMs ?? 1000);
  const win = makeEventTarget();
  const doc = Object.assign(makeEventTarget(), {
    hidden: false,
    visibilityState: "visible",
    defaultView: win,
  });
  const canvas = {tagName: "CANVAS", id: "main-canvas"};
  const secondaryCanvas = {tagName: "CANVAS", id: "split-canvas"};
  const hostListeners = new Map();

  const state = {
    tool: opts.tool ?? "select",
    docKind: opts.docKind ?? "pcb",
    drag: opts.drag ?? null,
    panes: [{canvas, active: true}, {canvas: secondaryCanvas, active: false}],
  };

  let panesCalls = 0;
  let canvasCalls = 0;
  const host = {
    canvas: () => { canvasCalls++; return canvas; },
    panes: () => { panesCalls++; return state.panes; },
    tool: () => state.tool,
    doc: () => (state.docKind ? {kind: state.docKind} : null),
    ...(opts.omitHostDrag ? {} : {drag: () => state.drag}),
    on(type, fn) {
      if (!hostListeners.has(type)) hostListeners.set(type, new Set());
      hostListeners.get(type).add(fn);
      return () => hostListeners.get(type)?.delete(fn);
    },
    emit(type, detail) {
      for (const fn of [...(hostListeners.get(type) || [])]) fn(detail);
    },
    listenerCount() {
      let n = 0;
      for (const s of hostListeners.values()) n += s.size;
      return n;
    },
  };

  // Fake WaffleAdaptive
  const timingRecords = [];
  const transitionRecords = [];
  const suppressionRecords = [];
  const adaptiveListeners = new Set();
  let estimateCalls = 0;
  let estimateMs = opts.estimateMs ?? 140;
  let prewarmEnabled = opts.prewarmEnabled ?? true;
  let predictions = opts.predictions ?? [];

  globalThis.WaffleAdaptive = {
    enabled: feature => (feature === "prewarm" ? prewarmEnabled : true),
    onChange(fn) {
      adaptiveListeners.add(fn);
      return () => { adaptiveListeners.delete(fn); };
    },
    timing: {
      estimate(key, ctx) {
        estimateCalls++;
        return {ms: estimateMs, key, ctx};
      },
      record(key, ms, ctx) {
        timingRecords.push({key, ms, ctx});
      },
    },
    transitions: {
      record(prev, next) {
        transitionRecords.push({prev, next});
      },
      predict(st, query) {
        return typeof predictions === "function" ? predictions(st, query) : predictions;
      },
    },
    suppression: {
      record(channel, ctx, signal) {
        suppressionRecords.push({channel, ctx, signal});
      },
    },
  };

  // Fake WaffleIdle
  let idleSeq = 0;
  const idleQueue = new Map();
  let idleScheduledCount = 0;
  let idleCancelledCount = 0;
  globalThis.WaffleIdle = {
    idle(fn, options) {
      const id = ++idleSeq;
      idleScheduledCount++;
      idleQueue.set(id, {id, fn, options});
      return id;
    },
    cancel(id) {
      if (idleQueue.delete(id)) idleCancelledCount++;
    },
    flush() {
      for (const [id, entry] of [...idleQueue]) {
        idleQueue.delete(id);
        entry.fn({didTimeout: false, timeRemaining: () => 50});
      }
    },
    pendingCount: () => idleQueue.size,
  };

  // Fake WafflePower
  let powerIdle = false;
  globalThis.WafflePower = {
    idle: () => powerIdle,
  };

  // Fake WaffleLazy
  const loaded = new Set(opts.loaded || []);
  const pending = new Set(opts.pending || []);
  const prefetched = [];
  globalThis.WaffleLazy = {
    has: name => loaded.has(name),
    pending: name => pending.has(name),
    prefetch: list => { prefetched.push([...list]); },
  };

  Sensors._reset();
  Sensors.setClock(clock);
  Sensors.attach(host, {doc, win});

  return {
    clock,
    doc,
    win,
    canvas,
    secondaryCanvas,
    host,
    state,
    timingRecords,
    transitionRecords,
    suppressionRecords,
    prefetched,
    loaded,
    pending,
    setEstimateMs: ms => { estimateMs = ms; },
    estimateCalls: () => estimateCalls,
    resetEstimateCalls: () => { estimateCalls = 0; },
    panesCalls: () => panesCalls,
    canvasCalls: () => canvasCalls,
    resetHostProbeCalls: () => { panesCalls = 0; canvasCalls = 0; },
    emitAdaptiveChange: ev => { for (const fn of [...adaptiveListeners]) fn(ev); },
    adaptiveListenerCount: () => adaptiveListeners.size,
    setPrewarmEnabled: v => { prewarmEnabled = v; },
    setPredictions: p => { predictions = p; },
    setPowerIdle: v => { powerIdle = v; },
    idleStats: () => ({scheduled: idleScheduledCount, cancelled: idleCancelledCount, pending: idleQueue.size}),
    flushIdle: () => globalThis.WaffleIdle.flush(),
  };
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error("FAIL:", name);
    throw err;
  } finally {
    Sensors._reset();
    delete globalThis.WaffleAdaptive;
    delete globalThis.WaffleIdle;
    delete globalThis.WafflePower;
    delete globalThis.WaffleLazy;
  }
}

// ---------------------------------------------------------------------------
// 1. Drag pause-before-release measurement, micro-jitter, click, cancel/blur
// ---------------------------------------------------------------------------
test("1. drag pause-before-release measures now - lastMoveAt and filters jitter/clicks/cancels", () => {
  const env = makeEnv({tool: "select", startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};

  // Normal drag: move to (140, 100) at t=1050, jitter < 2px at t=1150, release at t=1230 -> pauseMs = 180
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 100});
  env.clock.advance(50);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 100});
  env.clock.advance(100);
  // Micro-jitter: hypot(1, 1) = 1.414 < 2px must NOT reset lastMoveAt
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 141, clientY: 101});
  env.clock.advance(80);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 141, clientY: 101});

  assert.equal(env.timingRecords.length, 1);
  assert.deepEqual(env.timingRecords[0], {
    key: "drag.pause",
    ms: 180,
    ctx: {tool: "select", pointerType: "mouse"},
  });

  // Click without drag (no move >= 2px) must NOT record
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 2, pointerType: "pen", clientX: 200, clientY: 200});
  env.clock.advance(40);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 2, pointerType: "pen", clientX: 201, clientY: 201}); // 1.41px < 2
  env.clock.advance(120);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 2, pointerType: "pen", clientX: 201, clientY: 201});
  assert.equal(env.timingRecords.length, 1);

  // pointercancel must drop drag without recording
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 3, pointerType: "touch", clientX: 10, clientY: 10});
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 3, pointerType: "touch", clientX: 50, clientY: 10});
  env.clock.advance(200);
  env.doc.dispatch("pointercancel", {target: env.canvas, pointerId: 3});
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 3});
  assert.equal(env.timingRecords.length, 1);

  // blur must drop drag without recording
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 4, pointerType: "mouse", clientX: 10, clientY: 10});
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 4, pointerType: "mouse", clientX: 60, clientY: 10});
  env.clock.advance(200);
  env.win.dispatch("blur");
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 4});
  assert.equal(env.timingRecords.length, 1);

  // lostpointercapture must drop drag without recording
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 5, pointerType: "mouse", clientX: 10, clientY: 10});
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 5, pointerType: "mouse", clientX: 70, clientY: 10});
  env.clock.advance(150);
  env.doc.dispatch("lostpointercapture", {target: env.canvas, pointerId: 5});
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 5});
  assert.equal(env.timingRecords.length, 1);

  // Non-canvas target and right-click (button 2) must be ignored
  env.doc.dispatch("pointerdown", {target: {tagName: "BUTTON"}, button: 0, pointerId: 6, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: {tagName: "BUTTON"}, pointerId: 6, clientX: 50, clientY: 0});
  env.clock.advance(100);
  env.doc.dispatch("pointerup", {target: {tagName: "BUTTON"}, pointerId: 6});
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 2, pointerId: 7, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 7, clientX: 50, clientY: 0});
  env.clock.advance(100);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 7});
  assert.equal(env.timingRecords.length, 1);

  // Split pane canvas IS recognized
  env.doc.dispatch("pointerdown", {target: env.secondaryCanvas, button: 0, pointerId: 8, pointerType: "pen", clientX: 0, clientY: 0});
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {target: env.secondaryCanvas, pointerId: 8, pointerType: "pen", clientX: 30, clientY: 0});
  env.clock.advance(95);
  env.doc.dispatch("pointerup", {target: env.secondaryCanvas, pointerId: 8, pointerType: "pen", clientX: 30, clientY: 0});
  assert.equal(env.timingRecords.length, 2);
  assert.equal(env.timingRecords[1].ms, 95);
  assert.equal(env.timingRecords[1].ctx.pointerType, "pen");
});

// ---------------------------------------------------------------------------
// 2. Zero timers armed during drag when no onDragPause subscriber exists
// ---------------------------------------------------------------------------
test("2. zero timers ever armed during drag when no onDragPause subscriber is registered", () => {
  const env = makeEnv({tool: "move-object", startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};

  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
  for (let i = 1; i <= 10; i++) {
    env.clock.advance(16);
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: i * 10, clientY: 0});
    assert.equal(Sensors.activeTimerCount(), 0);
    assert.equal(env.clock.pendingCount(), 0);
  }
  env.clock.advance(300);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 0});

  assert.equal(env.clock.armedTotal(), 0, "must never arm setTimeout without subscriber");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.timingRecords.length, 1);
  assert.equal(env.timingRecords[0].ms, 300);
});

// ---------------------------------------------------------------------------
// 3. onDragPause subscriber: fires once, resets on move, cancels cleanly
// ---------------------------------------------------------------------------
test("3. onDragPause fires once at threshold, resets on move, cancels on up/cancel/blur/hidden", () => {
  const env = makeEnv({tool: "select", estimateMs: 120, startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  // Move -> timer armed -> move again before threshold resets timer -> wait -> fires once -> commit (hit)
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0);

  env.clock.advance(10);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, clientX: 20, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  assert.equal(env.clock.pendingCount(), 1);

  // Move again at +80ms (< 120ms): resets timer, should NOT have fired yet
  env.clock.advance(80);
  assert.equal(events.length, 0);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, clientX: 40, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  assert.equal(env.clock.pendingCount(), 1);

  // Advance +100ms (still < 120ms since last move): still not fired
  env.clock.advance(100);
  assert.equal(events.length, 0);

  // Advance +20ms (reaches 120ms): fires ONCE, activeTimerCount immediately drops to 0
  env.clock.advance(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "pause");
  assert.equal(events[0].thresholdMs, 120);
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);

  // Waiting longer never fires a second time (strictly one-shot)
  env.clock.advance(500);
  assert.equal(events.length, 1);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Release -> commit with outcome "hit" and leadMs = 500
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, clientX: 40, clientY: 0});
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "commit");
  assert.equal(events[1].outcome, "hit");
  assert.equal(events[1].leadMs, 500);
  assert.equal(events[1].pauseMs, 620);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Early release (before pause fires): cancels timer cleanly, notifies "late"
  events.length = 0;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0});
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 2, clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  env.clock.advance(50);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 2, clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "commit");
  assert.equal(events[0].outcome, "late");
  assert.equal(events[0].pauseMs, 50);

  // Move again AFTER pause fired -> notifies "reset" and re-arms one-shot timer
  events.length = 0;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 3, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 3, clientX: 25, clientY: 0});
  env.clock.advance(120);
  assert.equal(events[0].type, "pause");
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 3, clientX: 50, clientY: 0});
  assert.equal(events[1].type, "reset");
  assert.equal(events[1].outcome, "miss");
  assert.equal(Sensors.activeTimerCount(), 1);

  // Cancel on pointercancel
  env.doc.dispatch("pointercancel", {target: env.canvas, pointerId: 3});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);

  // Cancel on blur (after pause fired -> notifies cancel/miss)
  events.length = 0;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 4, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 4, clientX: 25, clientY: 0});
  env.clock.advance(120);
  assert.equal(events[0].type, "pause");
  env.win.dispatch("blur");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(events[1].type, "cancel");
  assert.equal(events[1].outcome, "miss");
  assert.equal(events[1].reason, "blur");

  // Cancel on visibilitychange (hidden)
  events.length = 0;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 5, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 5, clientX: 25, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  env.doc.hidden = true;
  env.doc.visibilityState = "hidden";
  env.doc.dispatch("visibilitychange");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);
  env.clock.advance(500);
  assert.equal(events.length, 0);
  env.doc.hidden = false;
  env.doc.visibilityState = "visible";

  // Cancel on host move-end (e.g., Escape key cancels drag without pointercancel)
  events.length = 0;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 9, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 9, clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  env.host.emit("move-end");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);

  // Clamp check: estimateMs below 40 -> 40; above 1200 -> 1200 (on a fresh drag since thresholdMs is cached per drag)
  env.setEstimateMs(10);
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 6, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 6, clientX: 20, clientY: 0});
  assert.equal(env.clock.lastDelay(), 40);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 6, clientX: 20, clientY: 0});

  env.setEstimateMs(5000);
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 7, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 7, clientX: 40, clientY: 0});
  assert.equal(env.clock.lastDelay(), 1200);

  // Unsubscribing last listener mid-drag immediately clears timer
  off();
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);
});

// ---------------------------------------------------------------------------
// 4. Pointer velocity & stillMs (zero timers, accurate px/ms, decays when stale)
// ---------------------------------------------------------------------------
test("4. pointerVelocity and stillMs compute accurate px/ms and decay to 0 when stale with 0 timers", () => {
  const env = makeEnv({startMs: 5000});

  assert.equal(Sensors.pointerVelocity(), 0);
  assert.equal(Sensors.stillMs(), 0);
  assert.equal(Sensors.lastPointerType(), "mouse");

  // Sample 1 at t=5000 -> still < 2 samples, velocity 0
  env.doc.dispatch("pointermove", {pointerType: "pen", clientX: 0, clientY: 0});
  assert.equal(Sensors.pointerVelocity(), 0);
  assert.equal(Sensors.stillMs(), 0);
  assert.equal(Sensors.lastPointerType(), "pen");

  // Sample 2 at t=5010, moved 15px in X -> 1.5 px/ms
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {pointerType: "pen", clientX: 15, clientY: 0});
  assert.ok(Math.abs(Sensors.pointerVelocity() - 1.5) < 1e-9);
  assert.equal(Sensors.stillMs(), 0);

  // Sample 3 at t=5030, moved 20px in Y -> total dist 35px over 30ms = 35/30 px/ms
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {pointerType: "touch", clientX: 15, clientY: 20});
  assert.ok(Math.abs(Sensors.pointerVelocity() - 35 / 30) < 1e-9);
  assert.equal(Sensors.lastPointerType(), "touch");

  // Advance 100ms (<= 150ms): still fresh, stillMs === 100
  env.clock.advance(100);
  assert.ok(Math.abs(Sensors.pointerVelocity() - 35 / 30) < 1e-9);
  assert.equal(Sensors.stillMs(), 100);
  // Explicit nowMs override works without advancing clock
  assert.equal(Sensors.stillMs(5080), 50);
  assert.equal(Sensors.pointerVelocity(5200), 0); // 5200 - 5030 = 170 > 150

  // Advance another 60ms (160ms since last move > 150ms): velocity decays to 0
  env.clock.advance(60);
  assert.equal(Sensors.pointerVelocity(), 0);
  assert.equal(Sensors.stillMs(), 160);

  // New burst after long pause: ignores stale oldest sample from prior burst
  env.clock.advance(500);
  env.doc.dispatch("pointermove", {pointerType: "mouse", clientX: 100, clientY: 100});
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {pointerType: "mouse", clientX: 140, clientY: 100});
  assert.ok(Math.abs(Sensors.pointerVelocity() - 2.0) < 1e-9);
  assert.equal(env.clock.armedTotal(), 0, "velocity tracking must arm 0 timers");
  assert.equal(Sensors.activeTimerCount(), 0);
});

// ---------------------------------------------------------------------------
// 5. Tool/document transitions & one-shot idle pre-warming
// ---------------------------------------------------------------------------
test("5. transitions record Markov steps, trigger one-shot prewarm, respect WafflePower.idle, clear timers", () => {
  const env = makeEnv({tool: "select", docKind: "pcb"});
  env.setPredictions((state, query) => {
    assert.equal(query.minProb, 0.30);
    assert.equal(query.minSamples, 4);
    if (state === "pcb:route") {
      return [
        {state: "pcb:route-diffpair", prob: 0.55, samples: 10},
        {state: "drc", prob: 0.35, samples: 6},
      ];
    }
    if (state === "schematic:select") {
      return [{state: "schematic:route", prob: 0.70, samples: 8}];
    }
    return [];
  });

  // Initial state seeded from host is "pcb:select" with 0 timers
  assert.equal(Sensors.activeTimerCount(), 0);

  // Transition pcb:select -> pcb:route
  Sensors.noteTool("route", "pcb");
  assert.deepEqual(env.transitionRecords, [{prev: "pcb:select", next: "pcb:route"}]);
  assert.equal(Sensors.activeTimerCount(), 1, "one-shot idle prewarm pending");
  assert.equal(env.idleStats().scheduled, 1);

  // Fire idle callback -> prefetches max 2 missing modules across two distinct predicted tools, leaves activeTimerCount === 0
  env.flushIdle();
  assert.deepEqual(env.prefetched, [["WaffleRouter", "WaffleDRC"]]);
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().pending, 0);

  // Self-transition is ignored (no duplicate record, no new prewarm)
  Sensors.noteTool("route", "pcb");
  assert.equal(env.transitionRecords.length, 1);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Skip already-loaded / pending modules
  env.loaded.add("WaffleRouter");
  env.pending.add("WaffleDRC");
  Sensors.noteAction("drc");
  assert.deepEqual(env.transitionRecords[1], {prev: "pcb:route", next: "drc"});
  // Transition back to pcb:route -> both WaffleRouter (loaded) and WaffleDRC (pending) skipped -> 0 timers
  Sensors.noteTool("route", "pcb");
  assert.equal(Sensors.activeTimerCount(), 0);
  // Make WaffleDRC un-pending -> falls through WaffleRouter to WaffleDRC
  env.pending.delete("WaffleDRC");
  Sensors.noteAction("drc");
  Sensors.noteTool("route", "pcb");
  assert.equal(Sensors.activeTimerCount(), 1);
  env.flushIdle();
  assert.deepEqual(env.prefetched[1], ["WaffleDRC"]);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Respects WafflePower.idle() === true (skips prewarm completely)
  env.setPowerIdle(true);
  env.state.docKind = "schematic";
  env.state.tool = "select";
  env.host.emit("document");
  assert.deepEqual(env.transitionRecords[5], {prev: "pcb:route", next: "schematic:select"});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().scheduled, 2, "must not schedule idle when WafflePower.idle() is true");

  // Re-enable power, test cancellation on detach()
  env.setPowerIdle(false);
  env.state.docKind = "pcb";
  env.state.tool = "select";
  env.host.emit("document");
  env.state.docKind = "schematic";
  env.state.tool = "select";
  env.host.emit("document");
  assert.equal(Sensors.activeTimerCount(), 1);
  Sensors.detach();
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().pending, 0);
  assert.equal(env.doc.listenerCount(), 0, "detach must remove all document listeners");
  assert.equal(env.win.listenerCount(), 0, "detach must remove all window listeners");
  assert.equal(env.host.listenerCount(), 0, "detach must remove all host listeners");

  // Flush after detach does nothing
  const countBefore = env.prefetched.length;
  env.flushIdle();
  assert.equal(env.prefetched.length, countBefore);
});

test("5b. prewarm respects WaffleAdaptive.enabled('prewarm') === false and replaces prior pending prewarm", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", prewarmEnabled: false});
  env.setPredictions([{state: "pcb:route", prob: 0.8, samples: 12}]);

  Sensors.noteTool("move-object", "pcb");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().scheduled, 0);

  // Enable prewarm: rapid transitions cancel prior pending prewarm so at most 1 is pending
  env.setPrewarmEnabled(true);
  Sensors.noteTool("select", "pcb");
  assert.equal(Sensors.activeTimerCount(), 1);
  Sensors.noteTool("place", "pcb");
  assert.equal(Sensors.activeTimerCount(), 1);
  assert.equal(env.idleStats().cancelled, 1);

  // visibilitychange (hidden) clears pending prewarm
  env.doc.hidden = true;
  env.doc.visibilityState = "hidden";
  env.doc.dispatch("visibilitychange");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().pending, 0);
});

// ---------------------------------------------------------------------------
// 6. Quick-undo detection within 2000ms vs > 2000ms
// ---------------------------------------------------------------------------
test("6. quick-undo within 2000ms of noteAccept records quickUndo; undo after 2500ms does not", () => {
  const env = makeEnv({startMs: 10000});

  // Accept at t=10000 with string ctx, undo at t=11200 (1200ms <= 2000ms) -> records quickUndo
  Sensors.noteAccept("route-suggest", "pcb:route");
  env.clock.advance(1200);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 1);
  assert.deepEqual(env.suppressionRecords[0], {
    channel: "route-suggest",
    ctx: "pcb:route",
    signal: "quickUndo",
  });

  // Second immediate undo does NOT double-record
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 1);

  // Non-string object ctx is sanitized to "" (never retains objects)
  Sensors.noteAccept("route-suggest", {tool: "route", bogusObj: {ref: "dropped"}});
  env.clock.advance(2000);
  env.host.emit("change", {source: "undo"});
  assert.equal(env.suppressionRecords.length, 2);
  assert.deepEqual(env.suppressionRecords[1], {
    channel: "route-suggest",
    ctx: "",
    signal: "quickUndo",
  });

  // Accept at t=13200, undo at t=15700 (2500ms > 2000ms) -> does NOT record
  Sensors.noteAccept("route-suggest", "pcb:route");
  env.clock.advance(2500);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 2);
});

// ---------------------------------------------------------------------------
// 8. Regression: noteAccept preserves string context (e.g. "pcb:hover") for quickUndo
// ---------------------------------------------------------------------------
test("8. noteAccept preserves string ctx ('pcb:hover') verbatim on quickUndo", () => {
  const env = makeEnv({startMs: 20000});

  Sensors.noteAccept("route-suggest", "pcb:hover");
  env.clock.advance(400);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 1);
  assert.strictEqual(env.suppressionRecords[0].channel, "route-suggest");
  assert.strictEqual(env.suppressionRecords[0].ctx, "pcb:hover");
  assert.strictEqual(env.suppressionRecords[0].signal, "quickUndo");

  // Trims whitespace and caps length at 64 chars
  const longCtx = "  " + "a".repeat(80) + "  ";
  Sensors.noteAccept("route-suggest", longCtx);
  env.clock.advance(100);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 2);
  assert.strictEqual(env.suppressionRecords[1].ctx, "a".repeat(64));

  // Null / undefined ctx falls back to ""
  Sensors.noteAccept("route-suggest", null);
  env.clock.advance(100);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 3);
  assert.strictEqual(env.suppressionRecords[2].ctx, "");
});

// ---------------------------------------------------------------------------
// 9. Regression: non-host drags (host.drag() === null) do NOT record drag.pause or emit 'late'
// ---------------------------------------------------------------------------
test("9. pointer drag with host.drag() === null neither records drag.pause nor emits spurious late commit", () => {
  const env = makeEnv({tool: "select", estimateMs: 120, startMs: 3000});
  env.state.drag = null; // e.g., box select or background drag without a host drag
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
  env.clock.advance(20);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0);
  env.clock.advance(180);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 0});

  assert.equal(env.timingRecords.length, 0, "must not record drag.pause when host.drag() is null");
  assert.equal(events.length, 0, "must not emit spurious late commit with thresholdMs: 0");
  assert.equal(env.estimateCalls(), 0, "must not call timing.estimate when host.drag() is null");
  off();

  // Minimal harness without host.drag function: still records drag.pause, still no spurious late commit
  const minEnv = makeEnv({tool: "select", startMs: 4000, omitHostDrag: true});
  const minEvents = [];
  const minOff = Sensors.onDragPause(ev => minEvents.push(ev));
  minEnv.doc.dispatch("pointerdown", {target: minEnv.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0});
  minEnv.clock.advance(20);
  minEnv.doc.dispatch("pointermove", {target: minEnv.canvas, pointerId: 1, clientX: 40, clientY: 0});
  minEnv.clock.advance(90);
  minEnv.doc.dispatch("pointerup", {target: minEnv.canvas, pointerId: 1, clientX: 40, clientY: 0});
  assert.equal(minEnv.timingRecords.length, 1);
  assert.equal(minEnv.timingRecords[0].ms, 90);
  assert.equal(minEvents.length, 0, "minimal harness without host.drag must not emit spurious late commit");
  minOff();
});

// ---------------------------------------------------------------------------
// 10. Regression: timing.estimate called AT MOST ONCE across 20 moves in a single drag
// ---------------------------------------------------------------------------
test("10. timing.estimate is called at most once across 20 moves during a single drag", () => {
  const env = makeEnv({tool: "move-object", estimateMs: 135, startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
  for (let i = 1; i <= 20; i++) {
    env.clock.advance(16);
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: i * 10, clientY: 0});
  }
  assert.equal(env.estimateCalls(), 1, "must cache thresholdMs once per drag across 20 moves");
  assert.equal(env.clock.lastDelay(), 135);

  // Let cached pause timer fire and commit
  env.clock.advance(135);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "pause");
  assert.equal(events[0].thresholdMs, 135);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 200, clientY: 0});
  assert.equal(env.estimateCalls(), 1);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Starting a second drag refreshes thresholdMs once for that new drag
  env.setEstimateMs(180);
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 2, pointerType: "mouse", clientX: 0, clientY: 0});
  for (let i = 1; i <= 5; i++) {
    env.clock.advance(16);
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 2, pointerType: "mouse", clientX: i * 10, clientY: 0});
  }
  assert.equal(env.estimateCalls(), 2);
  assert.equal(env.clock.lastDelay(), 180);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 2, pointerType: "mouse", clientX: 50, clientY: 0});
  off();
});

// ---------------------------------------------------------------------------
// 11. Regression: pagehide & WaffleAdaptive.clear cancel timers and leave activeTimerCount === 0
// ---------------------------------------------------------------------------
test("11. pagehide cancels active drag pause & pending prewarm; WaffleAdaptive clear cancels pending prewarm", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 120, startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};
  env.setPredictions([{state: "pcb:route", prob: 0.75, samples: 10}]);
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  // Verify pagehide listener is registered passively on window
  const pagehideListener = env.win.listeners().find(l => l.type === "pagehide");
  assert.ok(pagehideListener, "window must have pagehide listener");
  assert.equal(pagehideListener.passive, true, "pagehide listener must be passive");

  // Arm both a pending prewarm and an active drag pause timer
  Sensors.noteTool("move-object", "pcb");
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 2);
  assert.equal(env.idleStats().pending, 1);
  assert.equal(env.clock.pendingCount(), 1);

  // Dispatch pagehide -> cancels both drag pause and pending prewarm
  env.win.dispatch("pagehide");
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().pending, 0);
  assert.equal(env.clock.pendingCount(), 0);

  // Advance clock & flush idle -> neither fires
  env.clock.advance(500);
  env.flushIdle();
  assert.equal(events.length, 0);
  assert.equal(env.prefetched.length, 0);

  // WaffleAdaptive clear event ({type: "clear", scope: "all"}) cancels pending prewarm
  Sensors.noteTool("place", "pcb");
  assert.equal(Sensors.activeTimerCount(), 1);
  assert.equal(env.idleStats().pending, 1);
  assert.equal(env.adaptiveListenerCount(), 1);
  env.emitAdaptiveChange({type: "clear", scope: "all"});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.idleStats().pending, 0);

  // Detach removes pagehide and WaffleAdaptive.onChange listeners cleanly
  Sensors.detach();
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(env.adaptiveListenerCount(), 0);
  off();
});

// ---------------------------------------------------------------------------
// 12. Regression: Re-entrant detach() inside onDragPause({type:"reset"}) and onPointerDown restart
// ---------------------------------------------------------------------------
test("12. re-entrant detach() inside onDragPause reset and pointerdown restart leaves no TypeError or zombie timers", () => {
  // Case A: detach() inside onDragPause({type: "reset"}) during onPointerMove
  {
    const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000});
    env.state.drag = {kind: "move", before: {items: []}};
    const seen = [];
    const off = Sensors.onDragPause(ev => {
      seen.push(ev.type);
      if (ev.type === "reset") Sensors.detach();
    });

    env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 20, clientY: 0});
    env.clock.advance(100);
    assert.deepEqual(seen, ["pause"]);

    // Subsequent pointermove triggers reset -> subscriber calls detach() -> must NOT throw or arm zombie timer
    assert.doesNotThrow(() => {
      env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 0});
    });
    assert.deepEqual(seen, ["pause", "reset"]);
    assert.equal(Sensors.activeTimerCount(), 0);
    assert.equal(env.clock.pendingCount(), 0);
    assert.equal(env.doc.listenerCount(), 0);
    off();
  }

  // Case B: detach() inside cancelDrag("restart") triggered by a second onPointerDown
  {
    const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 2000});
    env.state.drag = {kind: "move", before: {items: []}};
    const seen = [];
    const off = Sensors.onDragPause(ev => {
      seen.push({type: ev.type, reason: ev.reason});
      if (ev.type === "cancel" && ev.reason === "restart") Sensors.detach();
    });

    env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 25, clientY: 0});
    env.clock.advance(100);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].type, "pause");

    // Second pointerdown while dragState is active -> cancelDrag("restart") -> subscriber calls detach()
    // Must NOT create a zombie dragState after detach!
    assert.doesNotThrow(() => {
      env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 2, pointerType: "mouse", clientX: 10, clientY: 10});
    });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], {type: "cancel", reason: "restart"});
    assert.equal(Sensors.activeTimerCount(), 0);
    assert.equal(env.clock.pendingCount(), 0);

    // Re-attach and verify no stale dragState survived from the aborted pointerdown
    Sensors.attach(env.host, {doc: env.doc, win: env.win});
    env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 2, pointerType: "mouse", clientX: 40, clientY: 10});
    assert.equal(env.timingRecords.length, 0);
    assert.equal(Sensors.activeTimerCount(), 0);
    off();
  }
});

// ---------------------------------------------------------------------------
// 13. Regression: Real move-drag filtering (exclude box, pan, resize, text, pre-threshold move)
// ---------------------------------------------------------------------------
test("13. box, pan, resize, text, and pre-threshold move (before:null) do NOT record/fire; real move with before DOES", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000});
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  const nonMoveDrags = [
    {kind: "box"},
    {kind: "pan"},
    {kind: "resize"},
    {kind: "text"},
    {kind: "move", before: null},
  ];
  for (let i = 0; i < nonMoveDrags.length; i++) {
    env.state.drag = nonMoveDrags[i];
    const pid = i + 1;
    env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: pid, pointerType: "mouse", clientX: 0, clientY: 0});
    env.clock.advance(20);
    env.doc.dispatch("pointermove", {target: env.canvas, pointerId: pid, pointerType: "mouse", clientX: 40, clientY: 0});
    assert.equal(Sensors.activeTimerCount(), 0, `no timer for ${JSON.stringify(nonMoveDrags[i])}`);
    env.clock.advance(150);
    env.doc.dispatch("pointerup", {target: env.canvas, pointerId: pid, pointerType: "mouse", clientX: 40, clientY: 0});
  }
  assert.equal(env.timingRecords.length, 0, "non-move drags must not record drag.pause");
  assert.equal(events.length, 0, "non-move drags must not emit onDragPause events");
  assert.equal(env.estimateCalls(), 0, "non-move drags must not call timing.estimate");

  // Real move drag: starts pre-threshold (before: null), then crosses threshold (before: {items: []})
  env.state.drag = {kind: "move", before: null};
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 10, pointerType: "mouse", clientX: 0, clientY: 0});
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 10, pointerType: "mouse", clientX: 3, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0, "still pre-threshold");

  // Editor promotes drag to real move with before snapshot
  env.state.drag = {kind: "move", before: {items: [{id: "U1"}]}};
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 10, pointerType: "mouse", clientX: 25, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1, "real move drag arms pause timer");
  env.clock.advance(100);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "pause");
  assert.equal(events[0].docKind, "pcb");
  assert.equal(events[0].dragKind, "move");
  env.clock.advance(30);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 10, pointerType: "mouse", clientX: 25, clientY: 0});

  assert.equal(env.timingRecords.length, 1);
  assert.equal(env.timingRecords[0].ms, 130);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "commit");
  assert.equal(events[1].outcome, "hit");
  assert.equal(events[1].docKind, "pcb");
  assert.equal(events[1].dragKind, "move");

  // Minimal mocks without kind ({} or boolean true) remain compatible
  env.state.drag = true;
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 11, pointerType: "mouse", clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 11, pointerType: "mouse", clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);
  env.clock.advance(60);
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 11, pointerType: "mouse", clientX: 30, clientY: 0});
  assert.equal(env.timingRecords.length, 2);
  assert.equal(Sensors.activeTimerCount(), 0);
  off();
});

// ---------------------------------------------------------------------------
// 14. Regression: Inactive split-pane tool & docKind refresh on move start
// ---------------------------------------------------------------------------
test("14. inactive split-pane refreshes tool and docKind when real move drag starts", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 110, startMs: 1000});
  env.state.drag = null;
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  // Capture-phase pointerdown fires on secondaryCanvas while active pane is still pcb/select
  env.doc.dispatch("pointerdown", {target: env.secondaryCanvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});

  // Editor activates the split pane (schematic / move-object) and starts a real move drag
  env.state.docKind = "schematic";
  env.state.tool = "move-object";
  env.state.drag = {kind: "move", before: {items: [{id: "R1"}]}};

  env.clock.advance(15);
  env.doc.dispatch("pointermove", {target: env.secondaryCanvas, pointerId: 1, pointerType: "mouse", clientX: 35, clientY: 0});
  env.clock.advance(110);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "pause");
  assert.equal(events[0].tool, "move-object");
  assert.equal(events[0].docKind, "schematic");
  assert.equal(events[0].dragKind, "move");

  env.clock.advance(40);
  env.doc.dispatch("pointerup", {target: env.secondaryCanvas, pointerId: 1, pointerType: "mouse", clientX: 35, clientY: 0});
  assert.equal(env.timingRecords.length, 1);
  assert.deepEqual(env.timingRecords[0].ctx, {tool: "move-object", pointerType: "mouse"});
  assert.equal(events[1].type, "commit");
  assert.equal(events[1].tool, "move-object");
  assert.equal(events[1].docKind, "schematic");
  assert.equal(events[1].dragKind, "move");
  off();
});

// ---------------------------------------------------------------------------
// 15. Regression: isDesignCanvas fast-rejects non-CANVAS elements without calling host.panes()
// ---------------------------------------------------------------------------
test("15. isDesignCanvas fast-rejects <button> and <div> without calling host.panes()", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", startMs: 1000});
  env.resetHostProbeCalls();

  env.doc.dispatch("pointerdown", {target: {tagName: "BUTTON"}, button: 0, pointerId: 1, clientX: 10, clientY: 10});
  env.doc.dispatch("pointerdown", {target: {tagName: "DIV"}, button: 0, pointerId: 2, clientX: 10, clientY: 10});
  env.doc.dispatch("pointerdown", {target: {tagName: "span"}, button: 0, pointerId: 3, clientX: 10, clientY: 10});
  env.doc.dispatch("pointerdown", {target: null, button: 0, pointerId: 4, clientX: 10, clientY: 10});

  assert.equal(env.panesCalls(), 0, "must never call host.panes() for non-canvas targets");
  assert.equal(env.canvasCalls(), 0, "must never call host.canvas() for non-canvas targets");

  // Unrelated canvas still probes host.canvas() and host.panes() and returns false
  env.doc.dispatch("pointerdown", {target: {tagName: "CANVAS", id: "other"}, button: 0, pointerId: 5, clientX: 10, clientY: 10});
  assert.equal(env.canvasCalls(), 1);
  assert.equal(env.panesCalls(), 1);
});

// ---------------------------------------------------------------------------
// 16. Regression: WebKit stuck-drag recovery when mouse pointermove reports buttons === 0
// ---------------------------------------------------------------------------
test("16. WebKit buttons === 0 cancels stuck mouse drag cleanly with activeTimerCount === 0", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", estimateMs: 100, startMs: 1000});
  env.state.drag = {kind: "move", before: {items: []}};
  const events = [];
  const off = Sensors.onDragPause(ev => events.push(ev));

  // Case A: mouse drag with armed pause timer receives pointermove with buttons === 0 -> cancels timer cleanly
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 30, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 1);

  env.clock.advance(40);
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 1, pointerType: "mouse", buttons: 0, clientX: 35, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(env.clock.pendingCount(), 0);
  env.clock.advance(300);
  assert.equal(events.length, 0);
  // Subsequent stray pointerup must not record drag.pause
  env.doc.dispatch("pointerup", {target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 35, clientY: 0});
  assert.equal(env.timingRecords.length, 0);

  // Case B: after pause has already fired, buttons === 0 emits cancel with reason "buttons-up"
  env.doc.dispatch("pointerdown", {target: env.canvas, button: 0, pointerId: 2, pointerType: "mouse", clientX: 0, clientY: 0});
  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 2, pointerType: "mouse", buttons: 1, clientX: 30, clientY: 0});
  env.clock.advance(100);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "pause");

  env.doc.dispatch("pointermove", {target: env.canvas, pointerId: 2, pointerType: "mouse", buttons: 0, clientX: 31, clientY: 0});
  assert.equal(Sensors.activeTimerCount(), 0);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "cancel");
  assert.equal(events[1].outcome, "miss");
  assert.equal(events[1].reason, "buttons-up");
  assert.equal(events[1].docKind, "pcb");
  assert.equal(events[1].dragKind, "move");
  off();
});

// ---------------------------------------------------------------------------
// 17. Regression: pick-point ignored by noteTool; canonical PREWARM_ALLOW & setClock epoch reset
// ---------------------------------------------------------------------------
test("17. pick-point is ignored by noteTool; canonical PREWARM_ALLOW prewarms two distinct tools; setClock resets ring/accept", () => {
  const env = makeEnv({tool: "select", docKind: "pcb", startMs: 1000});
  env.setPredictions(state => {
    if (state === "pcb:route") {
      return [
        {state: "pcb:route-diffpair", prob: 0.55, samples: 10},
        {state: "drc", prob: 0.40, samples: 8},
      ];
    }
    if (state === "pcb:move-object") {
      return [
        {state: "pcb:route-bus", prob: 0.50, samples: 6},
        {state: "pcb:pour", prob: 0.45, samples: 6},
      ];
    }
    if (state === "schematic:select") {
      return [
        {state: "schematic:sch-auto-wire", prob: 0.60, samples: 6},
        {state: "erc", prob: 0.35, samples: 5},
      ];
    }
    return [];
  });

  // pick-point (bare or prefixed) must NOT pollute Markov transitions or trigger prewarm
  Sensors.noteTool("pick-point", "pcb");
  Sensors.noteTool("pcb:pick-point", "pcb");
  assert.equal(env.transitionRecords.length, 0);
  assert.equal(Sensors.activeTimerCount(), 0);

  // Transition pcb:select -> pcb:route prewarms both WaffleRouter and WaffleDRC
  Sensors.noteTool("route", "pcb");
  assert.deepEqual(env.transitionRecords, [{prev: "pcb:select", next: "pcb:route"}]);
  env.flushIdle();
  assert.deepEqual(env.prefetched[0], ["WaffleRouter", "WaffleDRC"]);

  // pick-point in between must not break pcb:route -> pcb:move-object direct transition
  Sensors.noteTool("pick-point", "pcb");
  Sensors.noteTool("move-object", "pcb");
  assert.deepEqual(env.transitionRecords[1], {prev: "pcb:route", next: "pcb:move-object"});
  env.flushIdle();
  assert.deepEqual(env.prefetched[1], ["WaffleMultiRoute", "WafflePolygonPour"]);

  // schematic canonical entries
  Sensors.noteTool("select", "schematic");
  env.flushIdle();
  assert.deepEqual(env.prefetched[2], ["WaffleWireEdit", "WaffleERCUI"]);
  assert.equal(Sensors.activeTimerCount(), 0);

  // setClock clears velocity ring buffer and lastAccept so clock epoch switches never yield garbage deltas
  env.doc.dispatch("pointermove", {clientX: 0, clientY: 0});
  env.clock.advance(10);
  env.doc.dispatch("pointermove", {clientX: 20, clientY: 0});
  assert.ok(Sensors.pointerVelocity() > 0);
  Sensors.noteAccept("route-suggest", "pcb:route");

  const newClock = makeClock(50);
  Sensors.setClock(newClock);
  assert.equal(Sensors.pointerVelocity(), 0);
  assert.equal(Sensors.stillMs(), 0);
  Sensors.noteAction("undo");
  assert.equal(env.suppressionRecords.length, 0, "setClock must clear prior lastAccept");
});

// ---------------------------------------------------------------------------
// 7. Static zero-idle-CPU & layer_lint compliance guard
// ---------------------------------------------------------------------------
test("7. source code complies with zero-idle-CPU and layer_lint rules", () => {
  const src = fs.readFileSync(MODULE_PATH, "utf8");
  assert.ok(!/\bsetInterval\b/.test(src), "must never use setInterval");
  assert.ok(!/\brequestAnimationFrame\b/.test(src), "must never use requestAnimationFrame");
  assert.ok(!/\.setPointerCapture\b/.test(src), "must never call setPointerCapture");
  assert.ok(Object.isFrozen(Sensors), "exported API must be frozen");
  for (const key of [
    "attach", "detach", "onDragPause", "pointerVelocity", "stillMs",
    "lastPointerType", "noteTool", "noteAction", "noteAccept",
    "activeTimerCount", "setClock", "_reset",
  ]) {
    assert.equal(typeof Sensors[key], "function", `missing exported API: ${key}`);
  }
});

console.log(`adaptive-sensors.cjs: ${passed} tests passed`);
