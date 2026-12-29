"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");

const Adaptive = require(path.resolve(__dirname, "../../app/shell/workbench/adaptive.js"));
const Sensors = require(path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js"));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ok:", name);
  } catch (err) {
    console.error("  FAIL:", name);
    throw err;
  } finally {
    Sensors._reset();
    Adaptive._resetMemory();
    Adaptive.setTestEnabled(null);
    Adaptive.setClock(null);
  }
}

function makeEventTarget() {
  const listeners = [];
  return {
    addEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      const passive = typeof opts === "object" && opts !== null ? !!opts.passive : false;
      listeners.push({ type, fn, capture, passive });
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
      const ev = { type, ...event };
      for (const l of [...listeners]) {
        if (l.type === type) l.fn(ev);
      }
    },
    listenerCount() { return listeners.length; },
    listeners() { return [...listeners]; },
  };
}

function makeClock(startMs = 1000) {
  let t = startMs;
  let seq = 0;
  let maxConcurrent = 0;
  const timers = new Map();

  function setTimeoutFake(fn, ms) {
    const id = ++seq;
    timers.set(id, { id, fn, due: t + Math.max(0, ms || 0), delay: ms });
    if (timers.size > maxConcurrent) maxConcurrent = timers.size;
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
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    advance,
    pendingCount: () => timers.size,
    maxConcurrent: () => maxConcurrent,
    lastDelay: () => {
      let last = null;
      for (const e of timers.values()) last = e.delay;
      return last;
    },
  };
}

function makeStorage() {
  const map = new Map();
  let writes = 0;
  return {
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { writes++; map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    writeCount: () => writes,
  };
}

const HOST_SLOTS = { WafflePrefs: "prefs", WaffleNavHost: "editor", WaffleI18n: "i18n" };
function withGlobals(overrides, fn) {
  const saved = new Map();
  const savedSlots = new Map();
  const host = globalThis.WaffleKernelHost;
  for (const [k, v] of Object.entries(overrides)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, k);
    saved.set(k, desc);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    if (host && HOST_SLOTS[k]) savedSlots.set(HOST_SLOTS[k], host.provide(HOST_SLOTS[k], v));
  }
  const restore = () => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    if (host) for (const [slot, prev] of savedSlots) host.provide(slot, prev);
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeSensorEnv(opts = {}) {
  const clock = makeClock(opts.startMs ?? 1000);
  const win = makeEventTarget();
  const doc = Object.assign(makeEventTarget(), {
    nodeType: 9,
    hidden: false,
    visibilityState: "visible",
    defaultView: win,
  });
  const canvas = { tagName: "CANVAS", id: "main-canvas" };
  const childCanvas = { tagName: "CANVAS", id: "torn-off-canvas" };
  const hostListeners = new Map();
  const state = {
    tool: opts.tool ?? "move-object",
    docKind: opts.docKind ?? "pcb",
    drag: opts.drag ?? { kind: "move", before: { items: [{ id: "U1" }] } },
    panes: [{ canvas, active: true }, { canvas: childCanvas, active: false }],
  };

  const host = {
    canvas: () => canvas,
    panes: () => state.panes,
    tool: () => state.tool,
    doc: () => ({ kind: state.docKind }),
    drag: () => state.drag,
    on(type, fn) {
      if (!hostListeners.has(type)) hostListeners.set(type, new Set());
      hostListeners.get(type).add(fn);
      return () => hostListeners.get(type)?.delete(fn);
    },
    emit(type, detail) {
      for (const fn of [...(hostListeners.get(type) || [])]) fn(detail);
    },
  };

  const thresholdsByConsumer = opts.thresholds || {
    "precommit-drc": 80,
    "pour-refill": 180,
    "drag-pause": 140,
  };
  const estimateCalls = [];
  const timingRecords = [];
  const fakeAdaptive = {
    enabled: () => true,
    onChange: () => () => {},
    timing: {
      estimate(metric, ctx) {
        estimateCalls.push({ metric, ctx });
        if (ctx?.consumer && Object.prototype.hasOwnProperty.call(thresholdsByConsumer, ctx.consumer)) {
          return thresholdsByConsumer[ctx.consumer];
        }
        return ctx?.fallbackMs ?? 140;
      },
      record(metric, ms, ctx) {
        timingRecords.push({ metric, ms, ctx });
      },
    },
  };

  return {
    clock,
    win,
    doc,
    canvas,
    childCanvas,
    state,
    host,
    fakeAdaptive,
    estimateCalls,
    timingRecords,
  };
}

async function main() {
  console.log("WaffleAdaptive Phase-3A core & sensor tests:");

  // -------------------------------------------------------------------------
  // 1. Per-consumer onDragPause multiplexing: single timer, staggered fire,
  //    drop at 120ms (hit + late), move at 120ms (reset only fired consumer)
  // -------------------------------------------------------------------------
  await test("1. onDragPause multiplexes precommit-drc (80ms) and pour-refill (180ms) on a single timer", () => {
    const env = makeSensorEnv();
    withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host, { doc: env.doc, win: env.win });

      const drcEvents = [];
      const pourEvents = [];
      const offDrc = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
      const offPour = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 180 });

      assert.equal(Sensors.activeTimerCount(), 0);

      // Drag 1: pause through both thresholds (80ms then 180ms), then drop at 220ms
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0 });
      for (let i = 1; i <= 5; i++) {
        env.clock.advance(10);
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: i * 10, clientY: 0 });
        assert.ok(Sensors.activeTimerCount() <= 1, "activeTimerCount must be <= 1 on every move");
        assert.equal(env.clock.pendingCount(), 1, "exactly 1 timer armed");
      }
      // Thresholds cached once per consumer on first real move drag (2 total calls across 5 moves)
      assert.equal(env.estimateCalls.length, 2);
      assert.equal(env.clock.lastDelay(), 80);

      // Advance 79ms: neither fired yet
      env.clock.advance(79);
      assert.equal(drcEvents.length, 0);
      assert.equal(pourEvents.length, 0);
      assert.equal(Sensors.activeTimerCount(), 1);

      // Advance +1ms (total 80ms): precommit-drc fires, pour-refill stays pending, single timer re-armed for 100ms
      env.clock.advance(1);
      assert.equal(drcEvents.length, 1);
      assert.equal(drcEvents[0].type, "pause");
      assert.equal(drcEvents[0].consumer, "precommit-drc");
      assert.equal(drcEvents[0].thresholdMs, 80);
      assert.equal(drcEvents[0].elapsedMs, 80);
      assert.equal(pourEvents.length, 0);
      assert.equal(Sensors.activeTimerCount(), 1);
      assert.equal(env.clock.pendingCount(), 1);
      assert.equal(env.clock.lastDelay(), 100);

      // Advance +100ms (total 180ms): pour-refill fires, no more unfired consumers -> 0 timers!
      env.clock.advance(100);
      assert.equal(drcEvents.length, 1);
      assert.equal(pourEvents.length, 1);
      assert.equal(pourEvents[0].type, "pause");
      assert.equal(pourEvents[0].consumer, "pour-refill");
      assert.equal(pourEvents[0].thresholdMs, 180);
      assert.equal(pourEvents[0].elapsedMs, 180);
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(env.clock.pendingCount(), 0);

      // Drop at +40ms (total 220ms): both get commit/hit with distinct leadMs; drag.pause recorded ONCE
      env.clock.advance(40);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 0 });
      assert.equal(env.timingRecords.length, 1);
      assert.equal(env.timingRecords[0].ms, 220);
      assert.equal(drcEvents.length, 2);
      assert.equal(drcEvents[1].type, "commit");
      assert.equal(drcEvents[1].outcome, "hit");
      assert.equal(drcEvents[1].consumer, "precommit-drc");
      assert.equal(drcEvents[1].leadMs, 140);
      assert.equal(drcEvents[1].thresholdMs, 80);
      assert.equal(drcEvents[1].pauseMs, 220);
      assert.equal(pourEvents.length, 2);
      assert.equal(pourEvents[1].type, "commit");
      assert.equal(pourEvents[1].outcome, "hit");
      assert.equal(pourEvents[1].consumer, "pour-refill");
      assert.equal(pourEvents[1].leadMs, 40);
      assert.equal(pourEvents[1].thresholdMs, 180);
      assert.equal(pourEvents[1].pauseMs, 220);

      // Drag 2: drop at 120ms -> hit for precommit-drc (leadMs=40), late for pour-refill (leadMs=0)
      drcEvents.length = 0;
      pourEvents.length = 0;
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, pointerType: "pen", clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, pointerType: "pen", clientX: 30, clientY: 0 });
      env.clock.advance(120);
      assert.equal(drcEvents.length, 1);
      assert.equal(pourEvents.length, 0);
      assert.equal(Sensors.activeTimerCount(), 1);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 2, pointerType: "pen", clientX: 30, clientY: 0 });

      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(env.clock.pendingCount(), 0);
      assert.equal(env.timingRecords.length, 2);
      assert.equal(env.timingRecords[1].ms, 120);

      assert.equal(drcEvents.length, 2);
      assert.deepEqual(drcEvents[1], {
        type: "commit",
        outcome: "hit",
        consumer: "precommit-drc",
        pauseMs: 120,
        leadMs: 40,
        thresholdMs: 80,
        tool: "move-object",
        docKind: "pcb",
        dragKind: "move",
        pointerType: "pen",
        pointerId: 2,
      });
      assert.equal(pourEvents.length, 1);
      assert.deepEqual(pourEvents[0], {
        type: "commit",
        outcome: "late",
        consumer: "pour-refill",
        pauseMs: 120,
        leadMs: 0,
        thresholdMs: 180,
        tool: "move-object",
        docKind: "pcb",
        dragKind: "move",
        pointerType: "pen",
        pointerId: 2,
      });

      // Drag 3: move at 120ms -> reset ONLY for precommit-drc, NOT pour-refill, single timer re-armed for 80ms
      drcEvents.length = 0;
      pourEvents.length = 0;
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 3, pointerType: "mouse", clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 3, pointerType: "mouse", clientX: 20, clientY: 0 });
      env.clock.advance(120);
      assert.equal(drcEvents.length, 1);
      assert.equal(pourEvents.length, 0);

      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 3, pointerType: "mouse", clientX: 45, clientY: 0 });
      assert.equal(drcEvents.length, 2);
      assert.equal(drcEvents[1].type, "reset");
      assert.equal(drcEvents[1].outcome, "miss");
      assert.equal(drcEvents[1].consumer, "precommit-drc");
      assert.equal(pourEvents.length, 0, "unfired consumer must NOT receive reset");
      assert.equal(Sensors.activeTimerCount(), 1);
      assert.equal(env.clock.lastDelay(), 80);

      // Cancel at +100ms -> cancel ONLY for precommit-drc, NOT pour-refill
      drcEvents.length = 0;
      pourEvents.length = 0;
      env.clock.advance(100);
      assert.equal(drcEvents.length, 1);
      assert.equal(pourEvents.length, 0);
      env.doc.dispatch("pointercancel", { target: env.canvas, pointerId: 3 });
      assert.equal(drcEvents.length, 2);
      assert.equal(drcEvents[1].type, "cancel");
      assert.equal(drcEvents[1].outcome, "miss");
      assert.equal(drcEvents[1].consumer, "precommit-drc");
      assert.equal(pourEvents.length, 0, "unfired consumer must NOT receive cancel");
      assert.equal(Sensors.activeTimerCount(), 0);

      assert.equal(env.clock.maxConcurrent(), 1, "NEVER more than 1 concurrent setTimeout");
      offDrc();
      offPour();
      assert.equal(Sensors.activeTimerCount(), 0);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Re-entrant detach() inside consumer 1 aborts consumer 2 cleanly
  // -------------------------------------------------------------------------
  await test("2. re-entrant detach() inside consumer 1 safely aborts consumer 2 with activeTimerCount === 0", () => {
    // Case A: staggered thresholds (80ms vs 180ms)
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 180 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const c1 = [];
        const c2 = [];
        const off1 = Sensors.onDragPause(ev => {
          c1.push(ev.type);
          if (ev.type === "pause") Sensors.detach();
        }, { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => c2.push(ev.type), { consumer: "pour-refill", fallbackMs: 180 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 25, clientY: 0 });
        assert.equal(Sensors.activeTimerCount(), 1);

        assert.doesNotThrow(() => env.clock.advance(250));
        assert.equal(c1[0], "pause");
        assert.deepEqual(c2, [], "consumer 2 must be aborted when consumer 1 detaches");
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.clock.pendingCount(), 0);
        assert.equal(env.doc.listenerCount(), 0);

        off1();
        off2();
      });
    }

    // Case B: identical thresholds (both 80ms) — consumer 1 detaching must abort consumer 2 in same tick
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 80 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const c1 = [];
        const c2 = [];
        const off1 = Sensors.onDragPause(ev => {
          c1.push(ev.type);
          if (ev.type === "pause") Sensors.detach();
        }, { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => c2.push(ev.type), { consumer: "pour-refill", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 25, clientY: 0 });
        assert.doesNotThrow(() => env.clock.advance(80));
        assert.equal(c1[0], "pause");
        assert.deepEqual(c2, [], "consumer 2 at same threshold must be aborted after re-entrant detach()");
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.clock.pendingCount(), 0);

        off1();
        off2();
      });
    }

    // Case C: mid-drag unsubscribe of consumer 1 re-arms timer for consumer 2, unsubscribing consumer 2 clears timer
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 180 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const c2 = [];
        const off1 = Sensors.onDragPause(() => {}, { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => c2.push(ev), { consumer: "pour-refill", fallbackMs: 180 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 25, clientY: 0 });
        assert.equal(env.clock.lastDelay(), 80);

        env.clock.advance(30);
        off1(); // remaining for pour-refill is 180 - 30 = 150ms
        assert.equal(Sensors.activeTimerCount(), 1);
        assert.equal(env.clock.lastDelay(), 150);

        off2(); // no listeners left -> immediately 0 timers
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.clock.pendingCount(), 0);
        env.clock.advance(300);
        assert.equal(c2.length, 0);
      });
    }
  });

  // -------------------------------------------------------------------------
  // 3. Multi-window WaffleHostDocuments awareness
  // -------------------------------------------------------------------------
  await test("3. WaffleHostDocuments attaches torn-off documents when opts.doc is unpinned and cleans up on detach", () => {
    const env = makeSensorEnv();
    const childWin = makeEventTarget();
    const childDoc = Object.assign(makeEventTarget(), {
      nodeType: 9,
      hidden: false,
      visibilityState: "visible",
      defaultView: childWin,
    });

    const hostDocs = new Set([env.doc]);
    const hostDocListeners = new Set();
    const mockHostDocuments = {
      onDocument(fn) {
        hostDocListeners.add(fn);
        for (const d of hostDocs) fn({ type: "attach", doc: d, win: d.defaultView });
        return () => hostDocListeners.delete(fn);
      },
      attach(d) {
        hostDocs.add(d);
        for (const fn of [...hostDocListeners]) fn({ type: "attach", doc: d, win: d.defaultView });
      },
      detach(d) {
        hostDocs.delete(d);
        for (const fn of [...hostDocListeners]) fn({ type: "detach", doc: d, win: d.defaultView });
      },
    };

    withGlobals({
      document: env.doc,
      WaffleHostDocuments: mockHostDocuments,
      WaffleAdaptive: env.fakeAdaptive,
    }, () => {
      Sensors.setClock(env.clock);
      // Unpinned attach subscribes to WaffleHostDocuments and does not double-listen on main doc
      Sensors.attach(env.host);
      assert.equal(hostDocListeners.size, 1);
      const mainCount = env.doc.listenerCount();
      assert.ok(mainCount > 0);
      assert.equal(childDoc.listenerCount(), 0);

      // Tear off a child window -> sensors attach passive pointer listeners automatically
      mockHostDocuments.attach(childDoc);
      assert.ok(childDoc.listenerCount() > 0);
      assert.ok(childWin.listenerCount() > 0);
      assert.equal(env.doc.listenerCount(), mainCount, "main doc must not be double-subscribed");
      for (const l of childDoc.listeners()) {
        assert.equal(l.passive, true, `child doc listener ${l.type} must be passive`);
      }

      // Drag on torn-off canvas fires onDragPause and records drag.pause
      const events = [];
      const off = Sensors.onDragPause(ev => events.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
      childDoc.dispatch("pointerdown", { target: env.childCanvas, button: 0, pointerId: 7, pointerType: "mouse", clientX: 0, clientY: 0 });
      childDoc.dispatch("pointermove", { target: env.childCanvas, pointerId: 7, pointerType: "mouse", clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");
      assert.equal(events[0].consumer, "precommit-drc");
      env.clock.advance(25);
      childDoc.dispatch("pointerup", { target: env.childCanvas, pointerId: 7, pointerType: "mouse", clientX: 30, clientY: 0 });
      assert.equal(env.timingRecords.length, 1);
      assert.equal(env.timingRecords[0].ms, 105);

      // Detaching child doc removes all child listeners without harming main doc
      mockHostDocuments.detach(childDoc);
      assert.equal(childDoc.listenerCount(), 0);
      assert.equal(childWin.listenerCount(), 0);
      assert.equal(env.doc.listenerCount(), mainCount);

      // Re-attach child doc, then Sensors.detach() cleans up everything & unsubscribes from WaffleHostDocuments
      mockHostDocuments.attach(childDoc);
      assert.ok(childDoc.listenerCount() > 0);
      Sensors.detach();
      assert.equal(childDoc.listenerCount(), 0);
      assert.equal(childWin.listenerCount(), 0);
      assert.equal(env.doc.listenerCount(), 0);
      assert.equal(env.win.listenerCount(), 0);
      assert.equal(hostDocListeners.size, 0);
      assert.equal(Sensors.activeTimerCount(), 0);

      // Pinned opts.doc does NOT subscribe to WaffleHostDocuments
      Sensors.attach(env.host, { doc: env.doc, win: env.win });
      assert.equal(hostDocListeners.size, 0);
      off();
    });
  });

  // -------------------------------------------------------------------------
  // 4. WaffleAdaptive.cacheRanker("palette-warm"): working set protection,
  //    LRU tie-breaking, prewarm toggle fallback, forget, clear, zero I/O & timers
  // -------------------------------------------------------------------------
  await test("4. WaffleAdaptive.cacheRanker keeps hot pair over one-offs, breaks ties by LRU, respects prewarm & forget", () => {
    const storage = makeStorage();
    const prefsMap = new Map();
    const mockPrefs = { get: k => prefsMap.get(k) };
    let now = 1_700_000_000_000;

    withGlobals({ localStorage: storage, WafflePrefs: mockPrefs, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.setClock(() => now);

      const ranker = Adaptive.cacheRanker("palette-warm");
      assert.equal(ranker.scope, "palette-warm");
      assert.equal(Object.isFrozen(ranker), true);
      assert.equal(Adaptive.activeTimerCount(), 0);

      const A = { id: "doc-A" };
      const B = { id: "doc-B" };
      const C = { id: "doc-C" };
      const D = { id: "doc-D" };
      const keyOf = e => e.id;

      // Untouched entries tie at score 0 -> breaks tie by oldest (LRU: A)
      assert.equal(ranker.pickVictim([A, B, C, D], keyOf), A);
      assert.equal(ranker.pickVictim([A], keyOf), A);
      assert.equal(ranker.pickVictim([], keyOf), undefined);

      // Touch primary pair A and B repeatedly
      for (let i = 0; i < 6; i++) {
        now += 1000;
        assert.equal(ranker.touch("doc-A"), true);
        now += 1000;
        assert.equal(ranker.touch("doc-B"), true);
      }
      // Visit one-off C and D once each
      now += 1000;
      assert.equal(ranker.touch("doc-C"), true);
      now += 1000;
      assert.equal(ranker.touch("doc-D"), true);

      assert.ok(ranker.score("doc-A") > ranker.score("doc-C"));
      assert.ok(ranker.score("doc-B") > ranker.score("doc-D"));

      // pickVictim([A, B, C, D]) protects hot pair A & B, picks oldest of the one-offs (C)!
      assert.equal(ranker.pickVictim([A, B, C, D], keyOf), C);

      // Also works with generic iterables (e.g., Map.values() / Set) and string arrays without keyOf
      const map = new Map([["doc-A", A], ["doc-B", B], ["doc-C", C], ["doc-D", D]]);
      assert.equal(ranker.pickVictim(map.values(), keyOf), C);
      assert.equal(ranker.pickVictim(["doc-A", "doc-B", "doc-C", "doc-D"]), "doc-C");

      // Ties break by oldest (LRU): touch C and D at identical timestamp -> C still picked over D
      const tieRanker = Adaptive.cacheRanker("tie-test");
      tieRanker.touch("X", now);
      tieRanker.touch("Y", now);
      assert.equal(tieRanker.score("X", now), tieRanker.score("Y", now));
      assert.equal(tieRanker.pickVictim(["X", "Y"], null, now), "X");
      assert.equal(tieRanker.pickVictim(["Y", "X"], null, now), "Y");

      // enabled("prewarm") === false falls back to plain LRU (A) and makes touch/score no-op
      prefsMap.set("adaptive.prewarm", false);
      assert.equal(Adaptive.enabled("prewarm"), false);
      assert.equal(ranker.score("doc-A"), 0);
      assert.equal(ranker.touch("doc-E"), false);
      assert.equal(ranker.pickVictim([A, B, C, D], keyOf), A);
      assert.equal(ranker.pickVictim(map.values(), keyOf), A);

      // Re-enable prewarm: prior A/B/C/D scores still active, doc-E was not recorded
      prefsMap.set("adaptive.prewarm", true);
      assert.equal(ranker.score("doc-E"), 0);
      assert.equal(ranker.pickVictim([A, B, C, D], keyOf), C);

      // forget(id) drops entry while preserving others
      assert.equal(ranker.forget("doc-A"), true);
      assert.equal(ranker.forget("doc-nonexistent"), false);
      assert.equal(ranker.score("doc-A"), 0);
      assert.ok(ranker.score("doc-B") > 0);
      assert.equal(ranker.pickVictim([A, B, C, D], keyOf), A, "forgotten A now has score 0 and is picked first");

      // Non-string IDs rejected (never retain object references)
      assert.equal(ranker.touch(A), false);
      assert.equal(ranker.score(A), 0);

      // clear("timing") preserves in-memory cacheRanker; clear("all") clears it!
      Adaptive.clear("timing");
      assert.ok(ranker.score("doc-B") > 0);
      Adaptive.clear("all");
      assert.equal(ranker.score("doc-B"), 0);
      assert.equal(ranker.size(), 0);

      // ranker.clear() resets standalone ranker; custom halfLifeMs & maxEntries work
      const custom = Adaptive.cacheRanker("  custom-scope  ", { maxEntries: 2, halfLifeMs: 1000 });
      assert.equal(custom.scope, "custom-scope");
      custom.touch("k1", now);
      custom.touch("k2", now);
      custom.touch("k3", now);
      assert.equal(custom.size(), 2);
      assert.equal(custom.score("k1", now), 0);
      const sNow = custom.score("k3", now);
      const sLater = custom.score("k3", now + 4000);
      assert.ok(sNow > sLater && sLater > 0);
      custom.clear();
      assert.equal(custom.size(), 0);
      assert.equal(custom.score("k3", now), 0);

      // Zero localStorage writes and zero timers throughout
      assert.equal(storage.writeCount(), 0, "cacheRanker must NEVER write to localStorage");
      assert.equal(Adaptive.activeTimerCount(), 0, "cacheRanker must arm ZERO timers");
    });
  });

  // -------------------------------------------------------------------------
  // 5. Dedicated "waffle-adaptive-sensors-ready" event dispatched on load
  // -------------------------------------------------------------------------
  await test("5. adaptive-sensors.js dispatches waffle-adaptive-sensors-ready on globalThis", () => {
    const sensorsPath = require.resolve(path.resolve(__dirname, "../../app/shell/workbench/adaptive-sensors.js"));
    const prevCache = require.cache[sensorsPath];
    const prevGlobal = globalThis.WaffleAdaptiveSensors;
    const dispatched = [];
    let sensorsDefinedAtDispatch = false;

    function FakeEvent(type) {
      this.type = type;
    }

    try {
      withGlobals({
        Event: FakeEvent,
        dispatchEvent(ev) {
          dispatched.push(ev?.type);
          sensorsDefinedAtDispatch = Boolean(globalThis.WaffleAdaptiveSensors?.onDragPause);
        },
      }, () => {
        delete require.cache[sensorsPath];
        const loaded = require(sensorsPath);
        assert.equal(typeof loaded.onDragPause, "function");
      });
    } finally {
      if (prevCache) require.cache[sensorsPath] = prevCache;
      else delete require.cache[sensorsPath];
      globalThis.WaffleAdaptiveSensors = prevGlobal;
    }

    assert.deepEqual(dispatched, ["waffle-adaptive-sensors-ready"]);
    assert.equal(sensorsDefinedAtDispatch, true, "WaffleAdaptiveSensors must be assigned before dispatching ready event");
  });

  // -------------------------------------------------------------------------
  // 6. Early-firing setTimeout slop (0.5ms short) & sub-ms re-arm clamp
  // -------------------------------------------------------------------------
  await test("6. early-firing setTimeout (0.5ms short) fires once with zero spin and clamps re-arm delay >= 1ms", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 180 } });
    let t = 1000;
    let seq = 0;
    let totalArmed = 0;
    const armed = [];
    const customClock = {
      now: () => t,
      setTimeout(fn, ms) {
        const id = ++seq;
        totalArmed++;
        armed.push({ id, fn, delay: ms });
        return id;
      },
      clearTimeout(id) {
        const idx = armed.findIndex(e => e.id === id);
        if (idx >= 0) armed.splice(idx, 1);
      },
    };

    withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
      Sensors.setClock(customClock);
      Sensors.attach(env.host, { doc: env.doc, win: env.win });

      // Single consumer: timer wakes 0.5ms early (elapsed 79.5ms vs 80ms threshold) -> fires once, 0 spin
      const drcEvents = [];
      const off1 = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(armed.length, 1);
      assert.equal(armed[0].delay, 80);

      // Wake early at t = 1079.5 (0.5ms short of 80ms)
      t = 1079.5;
      const job1 = armed.shift();
      job1.fn();
      assert.equal(drcEvents.length, 1, "must fire once within 1ms timer slop");
      assert.equal(drcEvents[0].type, "pause");
      assert.equal(armed.length, 0, "must NOT spin/re-arm after firing sole consumer");
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(totalArmed, 1);

      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });

      // Two consumers + very early wake (1.3ms short): re-arms with Math.max(1, Math.ceil(1.3)) === 2, never 0ms
      const pourEvents = [];
      const off2 = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 180 });
      drcEvents.length = 0;
      t = 2000;
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
      assert.equal(armed.length, 1);

      // Wake 1.3ms early (outside 1ms slop): does not fire, re-arms for ceil(1.3) = 2ms
      t = 2078.7;
      armed.shift().fn();
      assert.equal(drcEvents.length, 0);
      assert.equal(armed.length, 1);
      assert.equal(armed[0].delay, 2, "fractional remaining must clamp with Math.max(1, Math.ceil(remaining))");

      // Wake at 2079.5 (within 1ms slop): fires consumer 1, re-arms consumer 2 for ceil(100.5) = 101ms
      t = 2079.5;
      armed.shift().fn();
      assert.equal(drcEvents.length, 1);
      assert.equal(pourEvents.length, 0);
      assert.equal(armed.length, 1);
      assert.equal(armed[0].delay, 101);

      off1();
      off2();
      assert.equal(Sensors.activeTimerCount(), 0);
    });
  });

  // -------------------------------------------------------------------------
  // 7. WafflePower.onChange -> idle() cancels prewarmToken & drag; noteTool while detached arms 0 timers
  // -------------------------------------------------------------------------
  await test("7. WafflePower.onChange idle cancels armed prewarmToken & drag; noteTool while detached arms 0 timers", () => {
    const env = makeSensorEnv();
    let powerIdle = false;
    const powerListeners = new Set();
    const mockPower = {
      idle: () => powerIdle,
      onChange(fn) {
        powerListeners.add(fn);
        return () => powerListeners.delete(fn);
      },
      setIdle(v) {
        powerIdle = v;
        for (const fn of [...powerListeners]) fn();
      },
    };

    let idleSeq = 0;
    const idleQueue = new Map();
    const mockIdle = {
      idle(fn) {
        const id = ++idleSeq;
        idleQueue.set(id, fn);
        return id;
      },
      cancel(id) { idleQueue.delete(id); },
    };

    const prefetched = [];
    const mockLazy = {
      has: () => false,
      pending: () => false,
      prefetch: list => prefetched.push(list),
    };

    const mockAdaptive = {
      enabled: () => true,
      onChange: () => () => {},
      timing: env.fakeAdaptive.timing,
      transitions: {
        record() {},
        predict: () => [{ state: "pcb:route", prob: 0.8, samples: 10 }],
      },
    };

    withGlobals({
      WaffleAdaptive: mockAdaptive,
      WafflePower: mockPower,
      WaffleIdle: mockIdle,
      WaffleLazy: mockLazy,
    }, () => {
      Sensors.setClock(env.clock);

      // While detached: noteTool() / noteAction() must arm ZERO timers
      Sensors.noteTool("move-object", "pcb");
      Sensors.noteAction("drc");
      assert.equal(Sensors.activeTimerCount(), 0, "noteTool while detached must arm 0 timers");
      assert.equal(idleQueue.size, 0);

      // Attach: subscribes to WafflePower.onChange
      Sensors.attach(env.host, { doc: env.doc, win: env.win });
      assert.equal(powerListeners.size, 1);

      // Arm both prewarmToken and drag pause timer
      const dragEvents = [];
      const offDrag = Sensors.onDragPause(ev => dragEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
      Sensors.noteTool("select", "pcb");
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 2);
      assert.equal(idleQueue.size, 1);

      // Flip WafflePower to idle -> cancels armed prewarmToken AND drag pause immediately
      mockPower.setIdle(true);
      assert.equal(Sensors.activeTimerCount(), 0, "power-idle must cancel prewarmToken and drag timer");
      assert.equal(idleQueue.size, 0);
      assert.equal(env.clock.pendingCount(), 0);
      assert.equal(prefetched.length, 0);

      // Detach unsubscribes WafflePower.onChange
      Sensors.detach();
      assert.equal(powerListeners.size, 0);

      // After detach, noteTool() again arms 0 timers even when power is active
      powerIdle = false;
      Sensors.noteTool("route", "pcb");
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(idleQueue.size, 0);
      offDrag();
    });
  });

  // -------------------------------------------------------------------------
  // 8. Re-entrant detach() across TWO listeners of the SAME consumer on commit & cancel
  // -------------------------------------------------------------------------
  await test("8. re-entrant detach() in listener 1 aborts listener 2 of the same consumer on commit and cancel", () => {
    // Case A: commit
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const seen1 = [];
        const seen2 = [];
        const off1 = Sensors.onDragPause(ev => {
          seen1.push(ev.type);
          if (ev.type === "commit") Sensors.detach();
        }, { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => {
          seen2.push(ev.type);
        }, { consumer: "precommit-drc", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
        env.clock.advance(80);
        assert.deepEqual(seen1, ["pause"]);
        assert.deepEqual(seen2, ["pause"]);

        env.clock.advance(20);
        env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
        assert.deepEqual(seen1, ["pause", "commit"]);
        assert.deepEqual(seen2, ["pause"], "listener 2 of same consumer must NOT fire after listener 1 detaches on commit");
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.doc.listenerCount(), 0);

        off1();
        off2();
      });
    }

    // Case B: cancel
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const seen1 = [];
        const seen2 = [];
        const off1 = Sensors.onDragPause(ev => {
          seen1.push(ev.type);
          if (ev.type === "cancel") Sensors.detach();
        }, { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => {
          seen2.push(ev.type);
        }, { consumer: "precommit-drc", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
        env.clock.advance(80);
        assert.deepEqual(seen1, ["pause"]);
        assert.deepEqual(seen2, ["pause"]);

        env.doc.dispatch("pointercancel", { target: env.canvas, pointerId: 2 });
        assert.deepEqual(seen1, ["pause", "cancel"]);
        assert.deepEqual(seen2, ["pause"], "listener 2 of same consumer must NOT fire after listener 1 detaches on cancel");
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.doc.listenerCount(), 0);

        off1();
        off2();
      });
    }
  });

  // -------------------------------------------------------------------------
  // 9. Mid-drag unsubscribe + re-subscribe, drag-ended in timer/reset, setClock clear
  // -------------------------------------------------------------------------
  await test("9. mid-drag unsubscribe/re-subscribe, drag-ended cancellation, and setClock timer cleanup", () => {
    // Case A: unsubscribe last listener mid-drag -> re-subscribe mid-drag works & fires pause
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 120 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const drcEvents = [];
        const pourEvents = [];
        const off1 = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
        assert.equal(Sensors.activeTimerCount(), 1);

        // Unsubscribe last listener mid-drag (thresholds cleared to null, 0 timers)
        env.clock.advance(30);
        off1();
        assert.equal(Sensors.activeTimerCount(), 0);
        assert.equal(env.clock.pendingCount(), 0);

        // Re-subscribe a new consumer mid-drag -> seeds threshold and re-arms timer immediately
        const off2 = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 120 });
        assert.equal(Sensors.activeTimerCount(), 1);
        assert.equal(env.clock.lastDelay(), 90); // 120 - 30 = 90ms remaining

        // Subscribe a second consumer mid-drag while thresholds Map already exists
        const off1Again = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
        assert.equal(env.clock.lastDelay(), 50); // 80 - 30 = 50ms remaining

        env.clock.advance(50);
        assert.equal(drcEvents.length, 1);
        assert.equal(drcEvents[0].type, "pause");
        assert.equal(pourEvents.length, 0);

        env.clock.advance(40);
        assert.equal(pourEvents.length, 1);
        assert.equal(pourEvents[0].type, "pause");
        assert.equal(Sensors.activeTimerCount(), 0);

        env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
        off2();
        off1Again();
      });
    }

    // Case B: onPauseTimerFired when host drag ended silently -> emits cancel/miss ("drag-ended")
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 180 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const drcEvents = [];
        const pourEvents = [];
        const off1 = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });
        const off2 = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 180 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
        env.clock.advance(80);
        assert.equal(drcEvents.length, 1);
        assert.equal(drcEvents[0].type, "pause");

        // Host drag ends without move-end or pointerup
        env.state.drag = null;
        env.clock.advance(100);
        assert.equal(drcEvents.length, 2);
        assert.equal(drcEvents[1].type, "cancel");
        assert.equal(drcEvents[1].outcome, "miss");
        assert.equal(drcEvents[1].reason, "drag-ended");
        assert.equal(pourEvents.length, 0);
        assert.equal(Sensors.activeTimerCount(), 0);

        off1();
        off2();
      });
    }

    // Case C: reset listener ends host drag -> onPointerMove re-evaluates isRealMoveDrag and does NOT re-arm
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });

        const off = Sensors.onDragPause(ev => {
          if (ev.type === "reset") env.state.drag = null;
        }, { consumer: "precommit-drc", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 3, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 3, clientX: 30, clientY: 0 });
        env.clock.advance(80);
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 3, clientX: 60, clientY: 0 });
        assert.equal(Sensors.activeTimerCount(), 0, "must not re-arm timer if reset listener ended host drag");
        assert.equal(env.clock.pendingCount(), 0);
        off();
      });
    }

    // Case D: setClock() clears armed pause timer via OLD clearTimeoutFn before overwriting it
    {
      const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
      withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
        Sensors.setClock(env.clock);
        Sensors.attach(env.host, { doc: env.doc, win: env.win });
        const off = Sensors.onDragPause(() => {}, { consumer: "precommit-drc", fallbackMs: 80 });

        env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 4, clientX: 0, clientY: 0 });
        env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 4, clientX: 30, clientY: 0 });
        assert.equal(env.clock.pendingCount(), 1);

        const nextClock = makeClock(5000);
        Sensors.setClock(nextClock);
        assert.equal(env.clock.pendingCount(), 0, "old clock timer must be cancelled before overwriting clearTimeoutFn");
        assert.equal(Sensors.activeTimerCount(), 0);
        off();
      });
    }
  });

  // -------------------------------------------------------------------------
  // 10. Multi-window: unrelated window detach preserves main drag & attachedDoc detach releases ref
  // -------------------------------------------------------------------------
  await test("10. unrelated torn-off window detach does not cancel main drag; attachedDoc detach reassigns/clears", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
    const childWin = makeEventTarget();
    const childDoc = Object.assign(makeEventTarget(), {
      nodeType: 9,
      hidden: false,
      visibilityState: "visible",
      defaultView: childWin,
    });

    const hostDocs = new Set([env.doc]);
    const hostDocListeners = new Set();
    const mockHostDocuments = {
      onDocument(fn) {
        hostDocListeners.add(fn);
        for (const d of hostDocs) fn({ type: "attach", doc: d, win: d.defaultView });
        return () => hostDocListeners.delete(fn);
      },
      attach(d) {
        hostDocs.add(d);
        for (const fn of [...hostDocListeners]) fn({ type: "attach", doc: d, win: d.defaultView });
      },
      detach(d) {
        hostDocs.delete(d);
        for (const fn of [...hostDocListeners]) fn({ type: "detach", doc: d, win: d.defaultView });
      },
    };

    let idleSeq = 0;
    const idleQueue = new Map();
    const mockIdle = {
      idle(fn) { const id = ++idleSeq; idleQueue.set(id, fn); return id; },
      cancel(id) { idleQueue.delete(id); },
    };
    const mockLazy = { has: () => false, pending: () => false, prefetch() {} };
    const mockAdaptive = {
      enabled: () => true,
      onChange: () => () => {},
      timing: env.fakeAdaptive.timing,
      transitions: {
        record() {},
        predict: () => [{ state: "pcb:route", prob: 0.8, samples: 10 }],
      },
    };

    withGlobals({
      document: env.doc,
      WaffleHostDocuments: mockHostDocuments,
      WaffleAdaptive: mockAdaptive,
      WaffleIdle: mockIdle,
      WaffleLazy: mockLazy,
    }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host);
      mockHostDocuments.attach(childDoc);

      const events = [];
      const off = Sensors.onDragPause(ev => events.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

      // Start drag in main window
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 1);

      // Detach unrelated child window mid-drag -> MUST NOT cancel main-window drag!
      mockHostDocuments.detach(childDoc);
      assert.equal(Sensors.activeTimerCount(), 1, "detaching unrelated child window must not cancel main drag");
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");
      env.clock.advance(20);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "commit");
      assert.equal(events[1].outcome, "hit");

      // Re-attach childDoc, start drag in childDoc, detach childDoc -> DOES cancel childDoc drag
      events.length = 0;
      mockHostDocuments.attach(childDoc);
      childDoc.dispatch("pointerdown", { target: env.childCanvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      childDoc.dispatch("pointermove", { target: env.childCanvas, pointerId: 2, clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events[0].type, "pause");
      mockHostDocuments.detach(childDoc);
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "cancel");
      assert.equal(events[1].outcome, "miss");
      assert.equal(events[1].reason, "detach");

      // Re-attach childDoc, then detach main attachedDoc -> attachedDoc must reassign to childDoc (not retain mainDoc!)
      mockHostDocuments.attach(childDoc);
      env.doc.hidden = true;
      env.doc.visibilityState = "hidden";
      mockHostDocuments.detach(env.doc);
      assert.equal(env.doc.listenerCount(), 0);
      assert.equal(env.win.listenerCount(), 0);
      // Since attachedDoc reassigned to visible childDoc (not hidden detached env.doc), prewarm still schedules
      Sensors.noteTool("select", "pcb");
      assert.equal(idleQueue.size, 1, "attachedDoc must have reassigned from hidden detached doc to visible childDoc");

      // Now hide childDoc -> visHandler clears prewarm because childDoc is now attachedDoc
      childDoc.hidden = true;
      childDoc.visibilityState = "hidden";
      childDoc.dispatch("visibilitychange");
      assert.equal(idleQueue.size, 0, "reassigned attachedDoc visibilitychange must clear prewarm");

      // Detach last remaining doc (childDoc) -> attachedDoc becomes null cleanly
      mockHostDocuments.detach(childDoc);
      assert.equal(childDoc.listenerCount(), 0);
      assert.equal(childWin.listenerCount(), 0);
      off();
    });
  });

  // -------------------------------------------------------------------------
  // 11. move-end before pointerup (Escape cancel) vs pointerup before move-end (normal drop)
  // -------------------------------------------------------------------------
  await test("11. move-end before pointerup emits cancel/miss and NO subsequent commit/hit", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
    withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host, { doc: env.doc, win: env.win });

      const events = [];
      const off = Sensors.onDragPause(ev => events.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

      // Escape cancel: pause fires -> move-end fires BEFORE pointerup -> cancel/miss, then pointerup is a no-op
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");

      env.state.drag = null;
      env.host.emit("move-end");
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "cancel");
      assert.equal(events[1].outcome, "miss");
      assert.equal(events[1].reason, "move-end");
      assert.equal(Sensors.activeTimerCount(), 0);

      // Subsequent mouse release must NOT emit commit/hit or record drag.pause
      env.clock.advance(30);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(events.length, 2, "pointerup after move-end must NOT emit bogus commit/hit");
      assert.equal(env.timingRecords.length, 0, "Escape-cancelled drag must NOT record drag.pause");

      // Normal drop: capture-phase pointerup fires BEFORE editor finalizeDrag emits move-end
      events.length = 0;
      env.state.drag = { kind: "move", before: { items: [{ id: "U1" }] } };
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");

      env.clock.advance(25);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
      env.state.drag = null;
      env.host.emit("move-end");
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "commit");
      assert.equal(events[1].outcome, "hit");
      assert.equal(env.timingRecords.length, 1);
      assert.equal(env.timingRecords[0].ms, 105);

      off();
    });
  });

  // -------------------------------------------------------------------------
  // 12. WaffleAdaptive hardening: cacheRanker maxEntries clamp, pickVictim string guard,
  //     and speculate() hidden-document fallback when WafflePower is absent
  // -------------------------------------------------------------------------
  await test("12. cacheRanker maxEntries clamp [1,256], pickVictim('abc') === null, and speculate hidden-doc fallback", async () => {
    const storage = makeStorage();
    let now = 1_700_000_000_000;
    const hiddenDoc = { hidden: true, visibilityState: "hidden" };

    await withGlobals({
      localStorage: storage,
      navigator: { webdriver: false },
      WafflePower: undefined,
      document: hiddenDoc,
    }, async () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.setClock(() => now);

      // maxEntries upper clamp: 1000 -> 256
      const big = Adaptive.cacheRanker("clamp-high", { maxEntries: 1000 });
      for (let i = 0; i < 300; i++) {
        big.touch(`k-${i}`, now + i);
      }
      assert.equal(big.size(), 256, "maxEntries must clamp upper bound to 256");

      // maxEntries lower clamp: 0 and negative -> 1
      const zero = Adaptive.cacheRanker("clamp-zero", { maxEntries: 0 });
      zero.touch("a", now);
      zero.touch("b", now + 1);
      assert.equal(zero.size(), 1, "maxEntries: 0 must clamp to 1");

      const neg = Adaptive.cacheRanker("clamp-neg", { maxEntries: -10 });
      neg.touch("a", now);
      neg.touch("b", now + 1);
      assert.equal(neg.size(), 1, "negative maxEntries must clamp to 1");

      // pickVictim rejects strings, null, undefined, non-iterables with null
      assert.strictEqual(big.pickVictim("abc"), null);
      assert.strictEqual(big.pickVictim(""), null);
      assert.strictEqual(big.pickVictim(null), null);
      assert.strictEqual(big.pickVictim(undefined), null);
      assert.strictEqual(big.pickVictim(42), null);

      // speculate() skips background work when WafflePower is absent & document is hidden
      let ranBg = false;
      const skipped = Adaptive.speculate({
        channel: "hidden-fallback",
        run() { ranBg = true; return 1; },
      });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, "power-idle");
      assert.equal(ranBg, false);

      // priority: "immediate" still runs even when hidden
      const imm = Adaptive.speculate({
        channel: "hidden-immediate",
        priority: "immediate",
        run: () => 99,
      });
      assert.equal(imm.skipped, undefined);
      assert.equal(await imm.promise, 99);

      // Visible document without WafflePower allows background speculation
      hiddenDoc.hidden = false;
      hiddenDoc.visibilityState = "visible";
      const bg = Adaptive.speculate({
        channel: "visible-fallback",
        run: () => 77,
      });
      assert.equal(bg.skipped, undefined);
      assert.equal(await bg.promise, 77);
    });
  });

  // -------------------------------------------------------------------------
  // 13. Power-idle & hidden-doc timer gate in onPointerMove and mid-drag onDragPause
  // -------------------------------------------------------------------------
  await test("13. power-idle & hidden-doc moves and mid-drag onDragPause arm 0 timers", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80, "pour-refill": 120 } });
    let powerIdle = true;
    const mockPower = {
      idle: () => powerIdle,
      onChange: () => () => {},
    };

    withGlobals({ WaffleAdaptive: env.fakeAdaptive, WafflePower: mockPower }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host, { doc: env.doc, win: env.win });

      const drcEvents = [];
      const off1 = Sensors.onDragPause(ev => drcEvents.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

      // While WafflePower.idle() === true: pointermove arms 0 timers
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 0, "power-idle move must arm 0 timers");
      assert.equal(env.clock.pendingCount(), 0);

      // Mid-drag subscribe while power-idle must also arm 0 timers
      const pourEvents = [];
      const off2 = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 120 });
      assert.equal(Sensors.activeTimerCount(), 0, "mid-drag onDragPause while power-idle must arm 0 timers");
      assert.equal(env.clock.pendingCount(), 0);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      off2();

      // While doc.hidden === true (power active): pointermove & mid-drag onDragPause arm 0 timers
      powerIdle = false;
      env.doc.hidden = true;
      env.doc.visibilityState = "hidden";
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 35, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 0, "hidden-doc move must arm 0 timers");
      assert.equal(env.clock.pendingCount(), 0);

      const off3 = Sensors.onDragPause(ev => pourEvents.push(ev), { consumer: "pour-refill", fallbackMs: 120 });
      assert.equal(Sensors.activeTimerCount(), 0, "mid-drag onDragPause on hidden doc must arm 0 timers");
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 2, clientX: 35, clientY: 0 });
      off3();

      // visibilityState === "hidden" alone (hidden === false) also gates timer arming
      env.doc.hidden = false;
      env.doc.visibilityState = "hidden";
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 3, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 3, clientX: 40, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 0, "visibilityState==='hidden' must arm 0 timers");
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 3, clientX: 40, clientY: 0 });

      // Restoring visible + active power resumes normal timer arming
      env.doc.visibilityState = "visible";
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 4, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 4, clientX: 40, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 1);
      env.clock.advance(80);
      assert.equal(drcEvents.length, 1);
      assert.equal(drcEvents[0].type, "pause");
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 4, clientX: 40, clientY: 0 });
      off1();
    });
  });

  // -------------------------------------------------------------------------
  // 14. Ref-counted multi-window blur/pagehide surviving docA detach + cross-window scoping
  // -------------------------------------------------------------------------
  await test("14. ref-counted shared-window blur/pagehide survives docA detach; cross-window blur does not cancel win2 drag", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
    // docA (env.doc) and docB share win1 (env.win); doc2 lives in separate torn-off win2
    const docB = Object.assign(makeEventTarget(), {
      nodeType: 9,
      hidden: false,
      visibilityState: "visible",
      defaultView: env.win,
    });
    const win2 = makeEventTarget();
    const doc2 = Object.assign(makeEventTarget(), {
      nodeType: 9,
      hidden: false,
      visibilityState: "visible",
      defaultView: win2,
    });
    const canvasB = { tagName: "CANVAS", id: "docB-canvas" };
    env.state.panes = [
      { canvas: env.canvas, active: true },
      { canvas: canvasB, active: false },
      { canvas: env.childCanvas, active: false },
    ];

    const hostDocs = new Set([env.doc]);
    const hostDocListeners = new Set();
    const mockHostDocuments = {
      onDocument(fn) {
        hostDocListeners.add(fn);
        for (const d of hostDocs) fn({ type: "attach", doc: d, win: d.defaultView });
        return () => hostDocListeners.delete(fn);
      },
      attach(d) {
        hostDocs.add(d);
        for (const fn of [...hostDocListeners]) fn({ type: "attach", doc: d, win: d.defaultView });
      },
      detach(d) {
        hostDocs.delete(d);
        for (const fn of [...hostDocListeners]) fn({ type: "detach", doc: d, win: d.defaultView });
      },
    };

    let idleSeq = 0;
    const idleQueue = new Map();
    const mockIdle = {
      idle(fn) { const id = ++idleSeq; idleQueue.set(id, fn); return id; },
      cancel(id) { idleQueue.delete(id); },
    };
    const mockLazy = { has: () => false, pending: () => false, prefetch() {} };
    const mockAdaptive = {
      enabled: () => true,
      onChange: () => () => {},
      timing: env.fakeAdaptive.timing,
      transitions: {
        record() {},
        predict: () => [{ to: "pcb:route", prob: 0.8, count: 10 }],
      },
    };

    withGlobals({
      document: env.doc,
      WaffleHostDocuments: mockHostDocuments,
      WaffleAdaptive: mockAdaptive,
      WaffleIdle: mockIdle,
      WaffleLazy: mockLazy,
    }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host);
      assert.equal(env.win.listenerCount(), 2, "win1 attaches blur + pagehide once (0 -> 1)");

      // Attach docB sharing win1 (ref count 1 -> 2, still only 2 listeners on win1)
      mockHostDocuments.attach(docB);
      assert.equal(env.win.listenerCount(), 2, "sharing win1 must not duplicate blur/pagehide listeners");

      // Attach torn-off doc2 on win2 (0 -> 1)
      mockHostDocuments.attach(doc2);
      assert.equal(win2.listenerCount(), 2);

      // Detach docA (win1 ref count 2 -> 1): win1 MUST keep blur + pagehide for docB!
      mockHostDocuments.detach(env.doc);
      assert.equal(env.doc.listenerCount(), 0);
      assert.equal(env.win.listenerCount(), 2, "detaching docA must NOT strip blur/pagehide from docB sharing win1");

      const events = [];
      const off = Sensors.onDragPause(ev => events.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

      // Blur on win1 still cancels drag in docB after docA was detached
      docB.dispatch("pointerdown", { target: canvasB, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      docB.dispatch("pointermove", { target: canvasB, pointerId: 1, clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");
      env.win.dispatch("blur");
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "cancel");
      assert.equal(events[1].reason, "blur");

      // Pagehide on win1 still cancels prewarm & drag in docB
      events.length = 0;
      Sensors.noteTool("select", "pcb");
      assert.equal(idleQueue.size, 1);
      docB.dispatch("pointerdown", { target: canvasB, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      docB.dispatch("pointermove", { target: canvasB, pointerId: 2, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 2);
      env.win.dispatch("pagehide");
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(idleQueue.size, 0);

      // Cross-window isolation: win1 blur MUST NOT cancel active drag in win2 (doc2),
      // while win1 blur DOES clear primary win1's prewarm timer!
      events.length = 0;
      Sensors.noteTool("place", "pcb");
      assert.equal(idleQueue.size, 1);
      doc2.dispatch("pointerdown", { target: env.childCanvas, button: 0, pointerId: 3, clientX: 0, clientY: 0 });
      doc2.dispatch("pointermove", { target: env.childCanvas, pointerId: 3, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 2);

      env.win.dispatch("blur");
      assert.equal(idleQueue.size, 0, "primary win1 blur clears primary prewarm timer");
      assert.equal(Sensors.activeTimerCount(), 1, "win1 blur must NOT cancel drag in win2");

      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");
      env.clock.advance(20);
      doc2.dispatch("pointerup", { target: env.childCanvas, pointerId: 3, clientX: 30, clientY: 0 });
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "commit");
      assert.equal(events[1].outcome, "hit");

      // Conversely, win2 blur cancels drag in win2 WITHOUT clearing primary win1's prewarm timer
      events.length = 0;
      Sensors.noteTool("route", "pcb");
      assert.equal(idleQueue.size, 1);
      doc2.dispatch("pointerdown", { target: env.childCanvas, button: 0, pointerId: 4, clientX: 0, clientY: 0 });
      doc2.dispatch("pointermove", { target: env.childCanvas, pointerId: 4, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 2);
      win2.dispatch("blur");
      assert.equal(idleQueue.size, 1, "secondary win2 blur must NOT clear primary win1 prewarm timer");
      assert.equal(Sensors.activeTimerCount(), 1, "only prewarm timer remains after win2 drag cancelled");

      // Detaching docB drops win1 ref count 1 -> 0 and removes all listeners
      mockHostDocuments.detach(docB);
      assert.equal(env.win.listenerCount(), 0, "win1 listeners removed when last doc detaches (1 -> 0)");
      mockHostDocuments.detach(doc2);
      assert.equal(win2.listenerCount(), 0);
      off();
    });
  });

  // -------------------------------------------------------------------------
  // 15. setClock() resets dragState so stale pointerup/pointermove after epoch switch is a no-op
  // -------------------------------------------------------------------------
  await test("15. setClock() resets dragState so post-switch pointerup/move emits nothing", () => {
    const env = makeSensorEnv({ thresholds: { "precommit-drc": 80 } });
    withGlobals({ WaffleAdaptive: env.fakeAdaptive }, () => {
      Sensors.setClock(env.clock);
      Sensors.attach(env.host, { doc: env.doc, win: env.win });

      const events = [];
      const off = Sensors.onDragPause(ev => events.push(ev), { consumer: "precommit-drc", fallbackMs: 80 });

      // Start drag & let pause fire under old clock (t=1000..1080)
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 1, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 30, clientY: 0 });
      env.clock.advance(80);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "pause");

      // Switch to a brand new clock at an earlier epoch (t=100)
      const nextClock = makeClock(100);
      Sensors.setClock(nextClock);
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(env.clock.pendingCount(), 0);

      // Stale pointermove & pointerup for old drag must be ignored completely
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 1, clientX: 60, clientY: 0 });
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 1, clientX: 60, clientY: 0 });
      assert.equal(events.length, 1, "no reset/commit after setClock() cleared dragState");
      assert.equal(env.timingRecords.length, 0, "no bogus drag.pause timing recorded across clock epochs");
      assert.equal(Sensors.activeTimerCount(), 0);
      assert.equal(nextClock.pendingCount(), 0);

      // Fresh drag under nextClock works cleanly
      env.doc.dispatch("pointerdown", { target: env.canvas, button: 0, pointerId: 2, clientX: 0, clientY: 0 });
      env.doc.dispatch("pointermove", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
      assert.equal(Sensors.activeTimerCount(), 1);
      nextClock.advance(80);
      assert.equal(events.length, 2);
      assert.equal(events[1].type, "pause");
      nextClock.advance(25);
      env.doc.dispatch("pointerup", { target: env.canvas, pointerId: 2, clientX: 30, clientY: 0 });
      assert.equal(env.timingRecords.length, 1);
      assert.equal(env.timingRecords[0].ms, 105);
      off();
    });
  });

  console.log(`\nAll ${passed} adaptive-phase3-core tests passed.`);
}

require("../support/async-suite.cjs")(main);
