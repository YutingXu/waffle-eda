"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleTrace && typeof require === "function") require("../../kernel/trace/trace.js");
globalThis.WafflePerformanceDiagnostics = (() => {
  const G = globalThis;
  // Performance recording is opt-in. Durations are elapsed wall times on the monotonic
  // clock. Concurrent operations may overlap, and their durations should not be summed as CPU time.
  const COMPONENTS = "editor pcb schematic drawing panel 3d connectivity pours drc erc dfm insights routing library search notebook " +
    "history collaboration save autosave project import export manufacturing analysis extensions automation native ui workers idle settings";
  const OPERATIONS = "load command edit draw check compute request search save sync build publish idle fallback retry";
  const RENDER_STAGES = "retained-pan-overlay retained-pan-draw retained-zoom-draw retained-zoom-overlay " +
    "retained-copy-draw retained-copy-overlay full-scope full-overlay full-airwires full-draw " +
    "stationary-dispatch";
  const PERFORMANCE_VERSION = 1, MAX_DURATION = 2 ** 40;
  const catalog = text => new Map(text.split(" ").map((name, index) => [name, index]));
  const T = G.WaffleTrace, ENDS = new Set(["visible", "durable", "completed", "cancelled", "failed"]);
  const COUNTS = {queued: 0, started: 0, ready: 0, visible: 0, durable: 0, completed: 0, cancelled: 0, failed: 0};
  const emptyCounts = () => ({...COUNTS});
  let session = null, generation = 0, components, operations, renderStages, durationBands, countBands;

  function p95({samples}) {
    if (!samples.length) return null;
    return samples.slice().sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1];
  }
  const bounded = value => Number.isFinite(value) && value >= 0 && value <= MAX_DURATION;
  function bucket(value, {bounds, labels}) {
    const index = bounds.findIndex(bound => value < bound);
    return labels[index < 0 ? bounds.length : index];
  }
  function durationBucket(value) {
    if (!bounded(value)) return "not-measured";
    return bucket(value, durationBands ??= {bounds: [4, 8, 16, 33, 67],
      labels: ["under-4ms", "4-to-8ms", "8-to-16ms", "16-to-33ms", "33-to-67ms", "67ms-or-more"]});
  }
  function countBucket(value) {
    if (!Number.isSafeInteger(value) || !bounded(value)) return "unknown";
    return bucket(value, countBands ??= {bounds: [1, 5, 25, 100, 1000, 10000],
      labels: ["none", "1-to-4", "5-to-24", "25-to-99", "100-to-999", "1000-to-9999", "10000-or-more"]});
  }

  const activeSession = id => session?.id === id && session.leases > 0 ? session : null;
  const noop = () => {};
  function ownValue(source, key) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : null;
  }
  function frameDuration(source, key) {
    const value = ownValue(source, key);
    return bounded(value) ? value : null;
  }
  function frameWheelTail(source, total) {
    if (total === null || total > 5000) return null;
    try {
      const tail = ownValue(source, "wheelTail");
      if (!tail || typeof tail !== "object") return null;
      const stampSource = ownValue(tail, "stampSource");
      if (stampSource !== "dom-event" && stampSource !== "native-wheel-replay") return null;
      const stampToHandlerMs = frameDuration(tail, "stampToHandlerMs");
      const handlerToDrawMs = frameDuration(tail, "handlerToDrawMs");
      const drawMs = frameDuration(tail, "drawMs");
      if (stampToHandlerMs === null || handlerToDrawMs === null || drawMs === null ||
          Math.abs(stampToHandlerMs + handlerToDrawMs + drawMs - total) > 1e-6) return null;
      return {stampSource, stampToHandlerMs, handlerToDrawMs, drawMs};
    } catch { return null; }
  }
  // The Frame Monitor owns the distribution and sample window. Keep only its latest summary.
  function publishFrame(id, source) {
    const state = activeSession(id);
    if (!state || !source || typeof source !== "object") return false;
    let frame;
    try {
      frame = {
        drawCpuP95: frameDuration(source, "drawCpuP95"),
        wheelToDrawP95: frameDuration(source, "wheelToDrawP95"),
        commitCpuP95: frameDuration(source, "commitCpuP95"),
        followUpCpuP95: frameDuration(source, "followUpCpuP95"),
        callbackIntervalP95: frameDuration(source, "callbackIntervalP95")
      };
    } catch { return false; }
    if (Object.values(frame).every(value => value === null)) return false;
    const wheelTail = frameWheelTail(source, frame.wheelToDrawP95);
    if (activeSession(id) !== state) return false;
    state.frame = frame;
    state.wheelTail = wheelTail;
    return true;
  }
  function changed(state) {
    const listeners = state.listeners;
    if (!listeners?.size || state.notifying) return;
    state.notifying = true;
    try {
      for (const listener of [...listeners]) {
        if (!listeners.has(listener)) continue;
        try { listener(); } catch { /* an observer cannot break editor work */ }
      }
    } finally { state.notifying = false; }
  }

  // A span of the trace, for the session that opened it: a handle that outlives its session does nothing.
  function createSpan(id, span) {
    const step = (move, outcome) => {
      const state = activeSession(id);
      if (!state || !move(span, outcome)) return false;
      changed(state);
      return true;
    };
    const handle = {
      start: () => step(T.start),
      ready: () => step(T.ready),
      end: (outcome = "completed") => ENDS.has(outcome) && step(T.close, outcome),
      // fn is this span's work: what it asks for is noted as asked by it.
      turn: (fn, ...args) => activeSession(id) ? T.run(span, fn, ...args) : fn(...args),
      run(fn, ...args) {
        handle.start();
        let result;
        try { result = handle.turn(fn, ...args); }
        catch (error) { handle.end("failed"); throw error; }
        handle.end();
        return result;
      }
    };
    return handle;
  }
  function openSpan(id, component, operation, name, queued) {
    const state = activeSession(id);
    if (!state) return null;
    if (!state.components.has(component) || !state.operations.has(operation)) {
      if (G.ATRIUM_DEV && typeof component === "string" && typeof operation === "string") G.console?.warn?.("Not a performance name: " + component + " " + operation);
      return null;
    }
    const span = createSpan(id, T.open(operation, typeof name === "string" ? name : "", {owner: component, queued, recorded: true}));
    changed(state);
    return span;
  }
  function createRecorder(id) {
    return Object.freeze({
      begin(component, operation = "compute", name) { return openSpan(id, component, operation, name, false); },
      queue(component, operation = "compute", name) { return openSpan(id, component, operation, name, true); },
      carry: T.carry,
      get rendererStages() { return !!activeSession(id)?.stageLeases; },
      get rendererStageEpoch() {
        const state = activeSession(id);
        return state?.stageLeases ? state.stageEpoch : 0;
      },
      renderStage(operation, elapsed) {
        const state = activeSession(id);
        if (!state?.stageLeases || !bounded(elapsed)) return false;
        const stage = (renderStages ??= catalog(RENDER_STAGES)).get(operation);
        if (stage === undefined) return false;
        const row = state.stages[stage] ??= {counts: emptyCounts(), held: []};
        row.counts.started++; row.counts.completed++;
        row.held[(row.counts.started - 1) % 128] = elapsed;
        return true;
      },
      frame(summary) { return publishFrame(id, summary); },
      resetFrame() {
        const state = activeSession(id);
        if (!state?.frame) return false;
        state.frame = null;
        state.wheelTail = null;
        return true;
      },
      onChange(listener) {
        const state = activeSession(id);
        if (!state || typeof listener !== "function") return noop;
        (state.listeners ??= new Set()).add(listener);
        return () => { activeSession(id)?.listeners?.delete(listener); };
      }
    });
  }
  function startPerformance(options) {
    const detailed = options?.rendererStages === true;
    if (!session?.leases) {
      const id = ++generation;
      T.reset();
      session = {id, leases: 0, stageLeases: 0, stageEpoch: 0, stages: [], rows: null, frame: null, wheelTail: null,
        components: components ??= catalog(COMPONENTS), operations: operations ??= catalog(OPERATIONS),
        recorder: createRecorder(id), listeners: null, notifying: false};
    }
    const {id} = session;
    session.leases++;
    if (detailed) {
      if (session.stageLeases === 0) session.stageEpoch++;
      session.stageLeases++;
    }
    let stopped = false;
    return Object.freeze({stop() {
      const state = activeSession(id);
      if (!state || stopped) return false;
      stopped = true;
      if (detailed) state.stageLeases--;
      if (--state.leases === 0) { state.listeners?.clear(); state.rows = rowsOf(state); }
      return true;
    }});
  }
  // The trace's rows under the recorder's fixed names, in the order of the catalog; a row of any other name is left out.
  function rowsOf(state) {
    const {components, operations} = state, order = row => components.get(row.component) * operations.size + operations.get(row.operation);
    const rows = T.rows().map(({type, owner, counts, wait, held, whole}) => ({component: owner, operation: type, counts: Object.fromEntries(Object.keys(COUNTS).map(name => [name, counts[name] || 0])),
      queueP95: p95(wait), runP95: p95(held), endToEndP95: p95(whole)}));
    return [...rows.filter(row => components.has(row.component) && operations.has(row.operation)).sort((a, b) => order(a) - order(b)),
      ...state.stages.map((row, stage) => ({component: "pcb", operation: RENDER_STAGES.split(" ")[stage], stage: true,
        counts: {...row.counts}, queueP95: null, runP95: p95({samples: row.held}), endToEndP95: null})).filter(Boolean)];
  }
  function performanceSnapshot({shareable = false} = {}) {
    const state = session, shared = shareable === true;
    const rows = !state ? [] : (state.leases ? rowsOf(state) : state.rows).filter(row => !shared || !row.stage).map(({stage, ...row}) => ({...row,
      counts: Object.fromEntries(Object.entries(row.counts).map(([name, n]) => [name, shared ? countBucket(n) : n])),
      ...(shared && {queueP95: durationBucket(row.queueP95), runP95: durationBucket(row.runP95), endToEndP95: durationBucket(row.endToEndP95)})}));
    const frame = state?.frame, wheelTail = state?.wheelTail;
    return {version: PERFORMANCE_VERSION, recording: !!state?.leases, rows, ...(frame && {
      frame: shareable === true ? Object.fromEntries(Object.entries(frame).map(([key, value]) => [key, durationBucket(value)])) :
        {...frame, ...(wheelTail && {wheelTail: {...wheelTail}})}
    })};
  }

  WaffleKernelHost.provide("performance", () => (session?.leases ? session.recorder : null));
  return Object.freeze({
    get performance() { return session?.leases ? session.recorder : null; },
    startPerformance,
    performanceSnapshot,
    durationBucket,
    countBucket,
  });
})();
