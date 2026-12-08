"use strict";
// Passive interaction sensors for WaffleAdaptive (zero idle CPU, zero retained project/doc refs).
//   - Drag pause-before-release measurement & optional one-shot pause notification
//   - Zero-timer 3-sample pointer velocity & hover settle tracking
//   - Tool/document Markov transition recording, quick-undo detection, one-shot idle pre-warming
globalThis.WaffleAdaptiveSensors = (() => {
  const MOVE_THRESHOLD_PX = 2;
  const PAUSE_MIN_MS = 40;
  const PAUSE_MAX_MS = 1200;
  const PAUSE_FALLBACK_MS = 140;
  const TIMER_SLOP_MS = 1;
  const DEFAULT_PAUSE_CONSUMER = "drag-pause";
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const RING_CAP = 3;
  const STALE_VELOCITY_MS = 150;
  const QUICK_UNDO_MS = 2000;
  const PREWARM_MIN_PROB = 0.30;
  const PREWARM_MIN_SAMPLES = 4;
  const PREWARM_MAX_MODULES = 2;
  const PREWARM_TIMEOUT_MS = 2000;

  const GLOBAL_ACTIONS = new Set(["drc", "erc", "bom", "3d", "netlist", "panelize"]);
  const PREWARM_ALLOW = Object.freeze({
    "pcb:route": Object.freeze(["WaffleRouter"]),
    "pcb:route-diffpair": Object.freeze(["WaffleRouter"]),
    "pcb:route-multi": Object.freeze(["WaffleMultiRoute"]),
    "pcb:route-bus": Object.freeze(["WaffleMultiRoute"]),
    "pcb:move-object": Object.freeze(["WafflePCBEdit"]),
    "pcb:pour": Object.freeze(["WafflePolygonPour"]),
    "schematic:route": Object.freeze(["WaffleWireEdit"]),
    "schematic:sch-auto-wire": Object.freeze(["WaffleWireEdit"]),
    "drc": Object.freeze(["WaffleDRC"]),
    "erc": Object.freeze(["WaffleERC"]),
  });

  // Clock & timeout hooks (overridable via setClock for deterministic tests)
  let clockFn = null;
  let timeoutFn = null;
  let clearTimeoutFn = null;
  const now = () => (clockFn ? clockFn() : (globalThis.performance?.now?.() ?? Date.now()));
  const scheduleTimeout = (fn, ms) => (timeoutFn || globalThis.setTimeout)(fn, ms);
  const cancelTimeout = id => (clearTimeoutFn || globalThis.clearTimeout)(id);

  // Attachment state (never retains project, editor doc, or canvas elements; cleared on detach)
  let host = null;
  let attachedDoc = null;
  let attachedWin = null;
  let isAttached = false;
  let cleanups = [];
  const docCleanups = new Map();

  // Tracked one-shot handles (pause timeout + idle prewarm); MUST be 0 when idle
  const armedTimers = new Set();
  let pauseTimer = null;
  let prewarmToken = null;

  // Passive drag state (primitives & per-consumer threshold Map only)
  const dragPauseListeners = new Set();
  let dragState = null;

  // 3-entry pointer velocity ring buffer (pure O(1) arithmetic, zero timers)
  const ring = [
    {x: 0, y: 0, t: 0},
    {x: 0, y: 0, t: 0},
    {x: 0, y: 0, t: 0},
  ];
  let ringHead = 0;
  let ringCount = 0;
  let lastMoveTs = 0;
  let hasMove = false;
  let lastPType = "mouse";

  // Tool / document transition & quick-undo state (strings & primitive ctx only)
  let lastState = "";
  let lastTool = "";
  let lastDocKind = "";
  let lastAccept = null;

  function normalizePointerType(type) {
    if (type === "pen" || type === "touch" || type === "mouse") return type;
    return "mouse";
  }

  function sanitizeCtx(ctx) {
    return typeof ctx === "string" ? ctx.trim().slice(0, 64) : "";
  }

  function sanitizeConsumer(consumer) {
    if (typeof consumer !== "string") return DEFAULT_PAUSE_CONSUMER;
    const trimmed = consumer.trim().slice(0, 48);
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return DEFAULT_PAUSE_CONSUMER;
    return trimmed;
  }

  function readDocKind() {
    const kind = host?.doc?.()?.kind;
    if (typeof kind === "string" && kind) {
      lastDocKind = kind;
      return kind;
    }
    return lastDocKind;
  }

  function readTool() {
    const tool = host?.tool?.();
    if (typeof tool === "string" && tool && tool !== "pick-point") {
      lastTool = tool;
      return tool;
    }
    return lastTool;
  }

  function isRealMoveDrag(h) {
    const d = h?.drag?.();
    if (d === true) return true; // test mocks returning boolean true
    if (!d || typeof d !== "object") return false;
    if (typeof d.kind === "string") return d.kind === "move" && Boolean(d.before);
    return true; // minimal object mocks without kind
  }

  function formatState(tool, docKind) {
    if (typeof tool !== "string" || !tool) return "";
    if (tool.includes(":")) return tool;
    const kind = (typeof docKind === "string" && docKind) ? docKind : readDocKind();
    return kind ? kind + ":" + tool : tool;
  }

  function isDesignCanvas(target) {
    if (!target || (target.tagName && String(target.tagName).toUpperCase() !== "CANVAS")) return false;
    if (!host) return false;
    const activeCanvas = host.canvas?.();
    if (activeCanvas && target === activeCanvas) return true;
    const panes = host.panes?.();
    if (Array.isArray(panes)) {
      for (let i = 0; i < panes.length; i++) {
        if (panes[i]?.canvas === target) return true;
      }
    }
    return false;
  }

  function clearPauseTimer() {
    if (!pauseTimer) return;
    const token = pauseTimer;
    pauseTimer = null;
    token.cancelled = true;
    armedTimers.delete(token);
    if (token.id !== null && token.id !== undefined) {
      try { cancelTimeout(token.id); } catch { /* already cleared */ }
    }
  }

  function clearPrewarmTimer() {
    if (!prewarmToken) return;
    const token = prewarmToken;
    prewarmToken = null;
    token.cancelled = true;
    armedTimers.delete(token);
    if (token.id !== null && token.id !== undefined) {
      try { globalThis.WaffleIdle?.cancel?.(token.id); } catch { /* already cleared */ }
    }
  }

  function notifyConsumer(consumer, payload, activeState) {
    if (!isAttached || !dragPauseListeners.size) return;
    for (const entry of [...dragPauseListeners]) {
      if (!isAttached) return;
      if (entry.consumer !== consumer) continue;
      if (!dragPauseListeners.has(entry)) continue;
      if (activeState && dragState !== activeState) return;
      try { entry.fn(payload); } catch (err) { globalThis.console?.error?.(err); }
    }
  }

  function estimateDragPauseMs(tool, pointerType, consumer, fallbackMs) {
    const fb = Number.isFinite(fallbackMs) ? fallbackMs : PAUSE_FALLBACK_MS;
    const est = globalThis.WaffleAdaptive?.timing?.estimate?.("drag.pause", {
      tool,
      pointerType,
      consumer,
      fallbackMs: fb,
    });
    const raw = typeof est === "number" ? est : est?.ms;
    const ms = Number.isFinite(raw) ? raw : fb;
    return Math.max(PAUSE_MIN_MS, Math.min(PAUSE_MAX_MS, Math.round(ms)));
  }

  function armNextPauseTimer(state, currentNow) {
    if (!state || !state.thresholds || !dragPauseListeners.size) {
      clearPauseTimer();
      return;
    }
    let minThresholdMs = Infinity;
    for (const rec of state.thresholds.values()) {
      if (!rec.fired && rec.ms < minThresholdMs) {
        minThresholdMs = rec.ms;
      }
    }
    if (!Number.isFinite(minThresholdMs)) {
      clearPauseTimer();
      return;
    }
    const t = Number.isFinite(currentNow) ? currentNow : now();
    const remaining = Math.max(1, Math.ceil(minThresholdMs - (t - state.lastMoveAt)));
    armPauseTimer(remaining);
  }

  function onPauseTimerFired() {
    if (!dragState || !isAttached) return;
    if (!isRealMoveDrag(host)) {
      cancelDrag("drag-ended");
      return;
    }
    if (!dragState.moved || !dragState.thresholds || !dragPauseListeners.size) return;
    const state = dragState;
    const t = now();
    const elapsedMs = Math.max(0, t - state.lastMoveAt);
    const dragKind = host?.drag?.()?.kind || "move";

    const due = [];
    for (const [consumer, rec] of state.thresholds) {
      if (!rec.fired && rec.ms <= elapsedMs + TIMER_SLOP_MS) {
        due.push([consumer, rec]);
      }
    }
    if (due.length > 1) due.sort((a, b) => a[1].ms - b[1].ms);

    for (let i = 0; i < due.length; i++) {
      const [consumer, rec] = due[i];
      if (dragState !== state || !isAttached) return;
      if (rec.fired) continue;
      rec.fired = true;
      rec.firedAt = t;
      notifyConsumer(consumer, {
        type: "pause",
        consumer,
        tool: state.tool,
        docKind: state.docKind,
        dragKind,
        pointerType: state.pointerType,
        pointerId: state.pointerId,
        thresholdMs: rec.ms,
        elapsedMs,
      }, state);
      if (dragState !== state || !isAttached) return;
    }

    if (dragState === state && isAttached && dragPauseListeners.size > 0) {
      armNextPauseTimer(state, now());
    }
  }

  function armPauseTimer(delayMs) {
    clearPauseTimer();
    const token = {kind: "timeout", id: null, cancelled: false};
    let ran = false;
    const id = scheduleTimeout(() => {
      ran = true;
      armedTimers.delete(token);
      if (pauseTimer === token) pauseTimer = null;
      if (token.cancelled) return;
      onPauseTimerFired();
    }, delayMs);
    if (!ran && !token.cancelled) {
      token.id = id;
      pauseTimer = token;
      armedTimers.add(token);
    }
  }

  function cancelDrag(reason) {
    clearPauseTimer();
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    if (!state.thresholds || !dragPauseListeners.size) return;
    const dragKind = host?.drag?.()?.kind || "move";
    for (const [consumer, rec] of state.thresholds) {
      if (!rec.fired) continue;
      if (!isAttached) return;
      notifyConsumer(consumer, {
        type: "cancel",
        outcome: "miss",
        reason,
        consumer,
        tool: state.tool,
        docKind: state.docKind,
        dragKind,
        pointerType: state.pointerType,
        pointerId: state.pointerId,
      });
    }
  }

  // Velocity ring buffer update (O(1), zero allocations, zero timers)
  function recordPointerSample(x, y, t) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(t)) return;
    if (ringCount > 0) {
      const newestIdx = (ringHead + RING_CAP - 1) % RING_CAP;
      const newest = ring[newestIdx];
      if (t < newest.t) {
        ringHead = 0;
        ringCount = 0;
      } else if (t === newest.t) {
        newest.x = x;
        newest.y = y;
        lastMoveTs = t;
        hasMove = true;
        return;
      }
    }
    const slot = ring[ringHead];
    slot.x = x;
    slot.y = y;
    slot.t = t;
    ringHead = (ringHead + 1) % RING_CAP;
    if (ringCount < RING_CAP) ringCount++;
    lastMoveTs = t;
    hasMove = true;
  }

  // Returns instantaneous pointer speed in px/ms over the last 2-3 samples.
  // Optional `nowMs` must be in the monotonic clock domain (performance.now() / setClock).
  function pointerVelocity(nowMs) {
    if (ringCount < 2) return 0;
    const t = Number.isFinite(nowMs) ? nowMs : now();
    const newestIdx = (ringHead + RING_CAP - 1) % RING_CAP;
    const newest = ring[newestIdx];
    if (t < newest.t || t - newest.t > STALE_VELOCITY_MS) return 0;
    const prevIdx = (ringHead + RING_CAP - 2) % RING_CAP;
    const prev = ring[prevIdx];
    if (ringCount === 3) {
      const oldestIdx = ringHead; // when full, head points to oldest entry
      const oldest = ring[oldestIdx];
      if (newest.t - oldest.t <= STALE_VELOCITY_MS && newest.t > oldest.t) {
        const d01 = Math.hypot(prev.x - oldest.x, prev.y - oldest.y);
        const d12 = Math.hypot(newest.x - prev.x, newest.y - prev.y);
        return (d01 + d12) / (newest.t - oldest.t);
      }
    }
    const dt = newest.t - prev.t;
    if (dt <= 0) return 0;
    return Math.hypot(newest.x - prev.x, newest.y - prev.y) / dt;
  }

  // Returns milliseconds elapsed since the last pointermove sample.
  // Optional `nowMs` must be in the monotonic clock domain (performance.now() / setClock).
  function stillMs(nowMs) {
    if (!hasMove) return 0;
    const t = Number.isFinite(nowMs) ? nowMs : now();
    return Math.max(0, t - lastMoveTs);
  }

  function lastPointerType() {
    return lastPType;
  }

  // Passive DOM pointer & lifecycle handlers
  function onPointerDown(event, doc) {
    if (!event) return;
    if (event.pointerType) lastPType = normalizePointerType(event.pointerType);
    if (event.button != null && event.button !== 0) return;
    if (!isDesignCanvas(event.target)) return;
    if (dragState) cancelDrag("restart");
    if (!isAttached) return;
    const t = now();
    const x = Number.isFinite(event.clientX) ? event.clientX : 0;
    const y = Number.isFinite(event.clientY) ? event.clientY : 0;
    const pointerType = normalizePointerType(event.pointerType);
    lastPType = pointerType;
    dragState = {
      pointerId: event.pointerId ?? 0,
      pointerType,
      doc: doc || event.target?.ownerDocument || attachedDoc || null,
      lastMoveAt: t,
      lastX: x,
      lastY: y,
      moved: false,
      hostDrag: false,
      tool: readTool() || "select",
      docKind: readDocKind(),
      thresholds: null,
    };
  }

  function onPointerMove(event) {
    if (!event) return;
    const t = now();
    const x = Number.isFinite(event.clientX) ? event.clientX : NaN;
    const y = Number.isFinite(event.clientY) ? event.clientY : NaN;
    if (event.pointerType) lastPType = normalizePointerType(event.pointerType);
    if (Number.isFinite(x) && Number.isFinite(y)) recordPointerSample(x, y, t);
    if (!dragState) return;
    if (dragState.pointerType === "mouse" && event.buttons === 0) {
      cancelDrag("buttons-up");
      return;
    }
    if ((event.pointerId ?? 0) !== dragState.pointerId) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (Math.hypot(x - dragState.lastX, y - dragState.lastY) < MOVE_THRESHOLD_PX) return;

    dragState.lastMoveAt = t;
    dragState.lastX = x;
    dragState.lastY = y;
    dragState.moved = true;
    let isHostDragging = isRealMoveDrag(host);
    if (isHostDragging && !dragState.hostDrag) {
      dragState.hostDrag = true;
      dragState.tool = readTool() || dragState.tool;
      dragState.docKind = readDocKind();
    }

    if (dragState.thresholds) {
      let anyFired = false;
      for (const rec of dragState.thresholds.values()) {
        if (rec.fired) { anyFired = true; break; }
      }
      if (anyFired) {
        const state = dragState;
        const dragKind = host?.drag?.()?.kind || "move";
        const toReset = [];
        for (const [consumer, rec] of state.thresholds) {
          if (rec.fired) {
            rec.fired = false;
            rec.firedAt = 0;
            toReset.push(consumer);
          }
        }
        for (let i = 0; i < toReset.length; i++) {
          const consumer = toReset[i];
          notifyConsumer(consumer, {
            type: "reset",
            outcome: "miss",
            consumer,
            tool: state.tool,
            docKind: state.docKind,
            dragKind,
            pointerType: state.pointerType,
            pointerId: state.pointerId,
          }, state);
          if (dragState !== state || !isAttached) return;
        }
        isHostDragging = isRealMoveDrag(host);
      }
    }

    // Zero-timer guarantee: NEVER arm a timer unless a subscriber exists AND a host drag is active.
    if (dragPauseListeners.size > 0 && isHostDragging) {
      if (!dragState.thresholds) {
        const thresholds = new Map();
        for (const entry of dragPauseListeners) {
          if (!thresholds.has(entry.consumer)) {
            const ms = estimateDragPauseMs(dragState.tool, dragState.pointerType, entry.consumer, entry.fallbackMs);
            thresholds.set(entry.consumer, { ms, fired: false, firedAt: 0 });
          }
        }
        dragState.thresholds = thresholds;
      }
      armNextPauseTimer(dragState, t);
    } else {
      clearPauseTimer();
    }
  }

  function onPointerUp(event) {
    if (!dragState) return;
    if (event?.pointerId != null && event.pointerId !== dragState.pointerId) return;
    clearPauseTimer();
    const state = dragState;
    dragState = null;
    if (!state.moved) return;

    const hasHostDragProbe = Boolean(host && typeof host.drag === "function");
    if (hasHostDragProbe && !state.hostDrag) return;

    const t = now();
    const pauseMs = Math.max(0, t - state.lastMoveAt);
    globalThis.WaffleAdaptive?.timing?.record?.("drag.pause", pauseMs, {
      tool: state.tool,
      pointerType: state.pointerType,
    });
    if (dragPauseListeners.size > 0 && state.thresholds) {
      const dragKind = host?.drag?.()?.kind || "move";
      for (const [consumer, rec] of state.thresholds) {
        if (!isAttached) return;
        if (rec.fired) {
          notifyConsumer(consumer, {
            type: "commit",
            outcome: "hit",
            consumer,
            pauseMs,
            leadMs: Math.max(0, t - rec.firedAt),
            thresholdMs: rec.ms,
            tool: state.tool,
            docKind: state.docKind,
            dragKind,
            pointerType: state.pointerType,
            pointerId: state.pointerId,
          });
        } else if (state.hostDrag && rec.ms > 0) {
          notifyConsumer(consumer, {
            type: "commit",
            outcome: "late",
            consumer,
            pauseMs,
            leadMs: 0,
            thresholdMs: rec.ms,
            tool: state.tool,
            docKind: state.docKind,
            dragKind,
            pointerType: state.pointerType,
            pointerId: state.pointerId,
          });
        }
      }
    }
  }

  function onPointerCancel(event) {
    if (!dragState) return;
    if (event?.pointerId != null && event.pointerId !== dragState.pointerId) return;
    cancelDrag(event?.type || "pointercancel");
  }

  function onWindowBlur() {
    cancelDrag("blur");
    clearPrewarmTimer();
  }

  function onPageHide() {
    cancelDrag("pagehide");
    clearPrewarmTimer();
  }

  // Tool & document transitions + one-shot idle pre-warming
  function extractPredictedStates(raw) {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item === "string" && item) {
        out.push(item);
      } else if (item && typeof item === "object") {
        const st = item.state || item.next || item.to || item.key || "";
        if (typeof st === "string" && st) out.push(st);
      }
    }
    return out;
  }

  function maybePrewarm(state) {
    if (!isAttached || !state) return;
    const A = globalThis.WaffleAdaptive;
    if (!A?.enabled?.("prewarm")) return;
    if (globalThis.WafflePower?.idle?.()) return;
    if (attachedDoc?.hidden || attachedDoc?.visibilityState === "hidden") return;
    const L = globalThis.WaffleLazy;
    const I = globalThis.WaffleIdle;
    if (!L?.prefetch || !I?.idle) return;

    const predicted = extractPredictedStates(
      A.transitions?.predict?.(state, {minProb: PREWARM_MIN_PROB, minSamples: PREWARM_MIN_SAMPLES})
    );
    if (!predicted.length) return;

    const missing = [];
    const seen = new Set();
    for (let i = 0; i < predicted.length && missing.length < PREWARM_MAX_MODULES; i++) {
      const modules = PREWARM_ALLOW[predicted[i]];
      if (!modules) continue;
      for (let j = 0; j < modules.length && missing.length < PREWARM_MAX_MODULES; j++) {
        const name = modules[j];
        if (seen.has(name)) continue;
        seen.add(name);
        if (L.has?.(name) || L.pending?.(name)) continue;
        missing.push(name);
      }
    }
    if (!missing.length) return;

    clearPrewarmTimer();
    const batch = missing;
    const token = {kind: "idle", id: null, cancelled: false};
    let ran = false;
    const id = I.idle(() => {
      ran = true;
      armedTimers.delete(token);
      if (prewarmToken === token) prewarmToken = null;
      if (token.cancelled || !isAttached) return;
      if (!globalThis.WaffleAdaptive?.enabled?.("prewarm")) return;
      if (globalThis.WafflePower?.idle?.()) return;
      if (attachedDoc?.hidden || attachedDoc?.visibilityState === "hidden") return;
      const lazy = globalThis.WaffleLazy;
      if (!lazy?.prefetch) return;
      const stillMissing = batch.filter(name => !lazy.has?.(name) && !lazy.pending?.(name));
      if (stillMissing.length) lazy.prefetch(stillMissing);
    }, {timeout: PREWARM_TIMEOUT_MS});
    if (!ran && !token.cancelled) {
      token.id = id;
      prewarmToken = token;
      armedTimers.add(token);
    }
  }

  function transitionTo(nextState) {
    if (!nextState || nextState === lastState) return;
    const prevState = lastState;
    lastState = nextState;
    if (prevState) {
      globalThis.WaffleAdaptive?.transitions?.record?.(prevState, nextState);
    }
    maybePrewarm(nextState);
  }

  function syncFromHost() {
    const kind = readDocKind();
    const tool = readTool();
    const next = formatState(tool, kind);
    if (next) transitionTo(next);
  }

  function handleUndo() {
    if (!lastAccept) return;
    const accepted = lastAccept;
    lastAccept = null;
    const elapsed = now() - accepted.at;
    if (elapsed >= 0 && elapsed <= QUICK_UNDO_MS) {
      globalThis.WaffleAdaptive?.suppression?.record?.(accepted.channel, accepted.ctx, "quickUndo");
    }
  }

  function noteTool(tool, docKind) {
    if (typeof tool !== "string" || !tool) return;
    const bareTool = tool.includes(":") ? tool.slice(tool.indexOf(":") + 1) : tool;
    if (bareTool === "pick-point") return;
    if (typeof docKind === "string" && docKind) lastDocKind = docKind;
    lastTool = bareTool;
    const next = formatState(tool, docKind);
    if (next) transitionTo(next);
  }

  function noteAction(actionId) {
    if (typeof actionId !== "string" || !actionId) return;
    if (actionId === "undo") {
      handleUndo();
      return;
    }
    const next = actionId.includes(":") || GLOBAL_ACTIONS.has(actionId)
      ? actionId
      : formatState(actionId, readDocKind());
    if (next) transitionTo(next);
  }

  function noteAccept(channel, ctx) {
    if (typeof channel !== "string" || !channel) return;
    lastAccept = {
      channel,
      ctx: sanitizeCtx(ctx),
      at: now(),
    };
  }

  function onDragPause(listener, opts = {}) {
    if (typeof listener !== "function") return () => {};
    const consumer = sanitizeConsumer(opts?.consumer);
    const fallbackMs = Number.isFinite(opts?.fallbackMs) ? opts.fallbackMs : PAUSE_FALLBACK_MS;
    const entry = { fn: listener, consumer, fallbackMs };
    dragPauseListeners.add(entry);
    if (isAttached && dragState && dragState.moved && dragState.hostDrag && isRealMoveDrag(host)) {
      if (!dragState.thresholds) dragState.thresholds = new Map();
      if (!dragState.thresholds.has(consumer)) {
        const ms = estimateDragPauseMs(dragState.tool, dragState.pointerType, consumer, fallbackMs);
        dragState.thresholds.set(consumer, { ms, fired: false, firedAt: 0 });
        armNextPauseTimer(dragState, now());
      }
    }
    return () => {
      if (!dragPauseListeners.delete(entry)) return;
      if (dragPauseListeners.size === 0) {
        clearPauseTimer();
        if (dragState) dragState.thresholds = null;
        return;
      }
      if (dragState?.thresholds?.has(consumer)) {
        let stillUsed = false;
        for (const other of dragPauseListeners) {
          if (other.consumer === consumer) { stillUsed = true; break; }
        }
        if (!stillUsed) {
          dragState.thresholds.delete(consumer);
          if (pauseTimer) armNextPauseTimer(dragState, now());
        }
      }
    };
  }

  function attachDocument(doc, winOverride) {
    if (!doc || docCleanups.has(doc)) return;
    const localCleanups = [];
    const add = (target, type, handler, capture) => {
      if (!target?.addEventListener) return;
      const listenerOpts = capture ? {capture: true, passive: true} : {passive: true};
      target.addEventListener(type, handler, listenerOpts);
      localCleanups.push(() => {
        try { target.removeEventListener(type, handler, capture ? true : false); } catch { /* detached */ }
      });
    };
    const isMainDoc = doc === attachedDoc;
    const visHandler = () => {
      if (doc.hidden || doc.visibilityState === "hidden") {
        if (!dragState || !dragState.doc || dragState.doc === doc) cancelDrag("hidden");
        if (doc === attachedDoc) clearPrewarmTimer();
      }
    };
    const pointerDownHandler = ev => onPointerDown(ev, doc);

    add(doc, "pointerdown", pointerDownHandler, true);
    add(doc, "pointermove", onPointerMove, true);
    add(doc, "pointerup", onPointerUp, true);
    add(doc, "pointercancel", onPointerCancel, true);
    add(doc, "lostpointercapture", onPointerCancel, true);
    add(doc, "visibilitychange", visHandler, false);

    const win = winOverride || doc.defaultView || (isMainDoc && typeof globalThis.addEventListener === "function" ? globalThis : null);
    if (win && win !== doc) {
      if (isMainDoc || win !== attachedWin) {
        add(win, "blur", onWindowBlur, false);
        add(win, "pagehide", onPageHide, false);
      }
    } else if (isMainDoc) {
      add(doc, "blur", onWindowBlur, false);
      add(doc, "pagehide", onPageHide, false);
    }

    docCleanups.set(doc, {
      win: win || null,
      cleanup: () => {
        for (let i = 0; i < localCleanups.length; i++) {
          try { localCleanups[i](); } catch { /* ignore */ }
        }
      },
    });
  }

  function detachDocument(doc) {
    if (!doc) return;
    const rec = docCleanups.get(doc);
    if (!rec) return;
    docCleanups.delete(doc);
    try { rec.cleanup(); } catch { /* ignore */ }
  }

  function detach() {
    cancelDrag("detach");
    clearPrewarmTimer();
    isAttached = false;
    for (const rec of [...docCleanups.values()]) {
      try { rec.cleanup(); } catch { /* ignore */ }
    }
    docCleanups.clear();
    const list = cleanups;
    cleanups = [];
    for (let i = 0; i < list.length; i++) {
      try { list[i](); } catch { /* ignore */ }
    }
    host = null;
    attachedDoc = null;
    attachedWin = null;
  }

  function attach(navHost, opts = {}) {
    detach();
    host = navHost || globalThis.WaffleNavHost || null;
    const pinnedDoc = Boolean(opts && opts.doc);
    attachedDoc = opts.doc || globalThis.document || null;
    attachedWin = opts.win || attachedDoc?.defaultView || (typeof globalThis.addEventListener === "function" ? globalThis : null);
    isAttached = true;

    if (attachedDoc) {
      attachDocument(attachedDoc, attachedWin);
    }
    if (!pinnedDoc && typeof globalThis.WaffleHostDocuments?.onDocument === "function") {
      const offDocs = globalThis.WaffleHostDocuments.onDocument(ev => {
        if (!isAttached || !ev?.doc) return;
        if (ev.type === "attach") {
          if (!attachedDoc) {
            attachedDoc = ev.doc;
            attachedWin = ev.win || ev.doc.defaultView || null;
          }
          attachDocument(ev.doc, ev.win);
        } else if (ev.type === "detach") {
          detachDocument(ev.doc);
          if (dragState && (!dragState.doc || dragState.doc === ev.doc)) {
            cancelDrag("detach");
          }
          if (ev.doc === attachedDoc) {
            const nextEntry = docCleanups.entries().next().value;
            if (nextEntry) {
              attachedDoc = nextEntry[0];
              attachedWin = nextEntry[1].win || nextEntry[0].defaultView || null;
            } else {
              attachedDoc = null;
              attachedWin = null;
            }
          }
        }
      });
      if (typeof offDocs === "function") cleanups.push(offDocs);
    }

    if (typeof globalThis.WafflePower?.onChange === "function") {
      const offPower = globalThis.WafflePower.onChange(() => {
        if (globalThis.WafflePower?.idle?.()) {
          cancelDrag("power-idle");
          clearPrewarmTimer();
        }
      });
      if (typeof offPower === "function") cleanups.push(offPower);
    }

    if (typeof globalThis.WaffleAdaptive?.onChange === "function") {
      const offAdaptive = globalThis.WaffleAdaptive.onChange(ev => {
        if (ev?.type === "clear") clearPrewarmTimer();
      });
      if (typeof offAdaptive === "function") cleanups.push(offAdaptive);
    }

    if (host?.on) {
      const offDoc = host.on("document", () => syncFromHost());
      const offSel = host.on("selection", () => syncFromHost());
      const offChange = host.on("change", detail => {
        if (detail?.source === "undo") handleUndo();
        syncFromHost();
      });
      const offReplace = host.on("replace", () => {
        cancelDrag("replace");
        clearPrewarmTimer();
        lastAccept = null;
        const kind = readDocKind();
        const tool = readTool();
        lastState = formatState(tool, kind);
      });
      const offMoveEnd = host.on("move-end", () => cancelDrag("move-end"));
      for (const off of [offDoc, offSel, offChange, offReplace, offMoveEnd]) {
        if (typeof off === "function") cleanups.push(off);
      }
    }

    // Seed initial state string (without firing prewarm on startup)
    const initialKind = readDocKind();
    const initialTool = readTool();
    const initialState = formatState(initialTool, initialKind);
    if (initialState) lastState = initialState;
  }

  function activeTimerCount() {
    return armedTimers.size;
  }

  function setClock(fnOrObj) {
    clearPauseTimer();
    clearPrewarmTimer();
    if (typeof fnOrObj === "function") {
      clockFn = fnOrObj;
      timeoutFn = null;
      clearTimeoutFn = null;
    } else if (fnOrObj && typeof fnOrObj === "object") {
      clockFn = typeof fnOrObj.now === "function" ? fnOrObj.now : null;
      timeoutFn = typeof fnOrObj.setTimeout === "function" ? fnOrObj.setTimeout : null;
      clearTimeoutFn = typeof fnOrObj.clearTimeout === "function" ? fnOrObj.clearTimeout : null;
    } else {
      clockFn = null;
      timeoutFn = null;
      clearTimeoutFn = null;
    }
    ringHead = 0;
    ringCount = 0;
    lastMoveTs = 0;
    hasMove = false;
    lastAccept = null;
  }

  function _reset() {
    detach();
    dragPauseListeners.clear();
    ringHead = 0;
    ringCount = 0;
    for (let i = 0; i < RING_CAP; i++) {
      ring[i].x = 0;
      ring[i].y = 0;
      ring[i].t = 0;
    }
    lastMoveTs = 0;
    hasMove = false;
    lastPType = "mouse";
    lastState = "";
    lastTool = "";
    lastDocKind = "";
    lastAccept = null;
    setClock(null);
  }

  if (typeof globalThis.document !== "undefined" && globalThis.document?.addEventListener) {
    if (globalThis.WaffleNavCommon?.ready) {
      globalThis.WaffleNavCommon.ready(h => attach(h));
    }
  }

  return Object.freeze({
    attach,
    detach,
    onDragPause,
    pointerVelocity,
    stillMs,
    lastPointerType,
    noteTool,
    noteAction,
    noteAccept,
    activeTimerCount,
    setClock,
    _reset,
  });
})();
try {
  if (typeof globalThis.dispatchEvent === "function") {
    if (typeof globalThis.Event === "function") {
      globalThis.dispatchEvent(new globalThis.Event("waffle-adaptive-sensors-ready"));
    } else if (typeof globalThis.CustomEvent === "function") {
      globalThis.dispatchEvent(new globalThis.CustomEvent("waffle-adaptive-sensors-ready"));
    }
  }
} catch {}
if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptiveSensors;
