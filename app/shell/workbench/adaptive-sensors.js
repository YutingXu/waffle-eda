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

  // Attachment state (never retains project, editor doc, or canvas elements)
  let host = null;
  let attachedDoc = null;
  let attachedWin = null;
  let cleanups = [];

  // Tracked one-shot handles (pause timeout + idle prewarm); MUST be 0 when idle
  const armedTimers = new Set();
  let pauseTimer = null;
  let prewarmToken = null;

  // Passive drag state (primitives only)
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

  function notifyDragPause(payload) {
    if (!dragPauseListeners.size) return;
    for (const fn of [...dragPauseListeners]) {
      try { fn(payload); } catch (err) { globalThis.console?.error?.(err); }
    }
  }

  function estimateDragPauseMs(tool, pointerType) {
    const est = globalThis.WaffleAdaptive?.timing?.estimate?.("drag.pause", {
      tool,
      pointerType,
      consumer: "drag-pause",
      fallbackMs: PAUSE_FALLBACK_MS,
    });
    const raw = typeof est === "number" ? est : est?.ms;
    const ms = Number.isFinite(raw) ? raw : PAUSE_FALLBACK_MS;
    return Math.max(PAUSE_MIN_MS, Math.min(PAUSE_MAX_MS, Math.round(ms)));
  }

  function onPauseTimerFired() {
    if (!dragState || !dragState.moved || !dragPauseListeners.size || !isRealMoveDrag(host)) return;
    const t = now();
    dragState.pauseFired = true;
    dragState.pauseFiredAt = t;
    notifyDragPause({
      type: "pause",
      tool: dragState.tool,
      docKind: dragState.docKind,
      dragKind: host?.drag?.()?.kind || "move",
      pointerType: dragState.pointerType,
      pointerId: dragState.pointerId,
      thresholdMs: dragState.thresholdMs,
      elapsedMs: Math.max(0, t - dragState.lastMoveAt),
    });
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
    if (state.pauseFired && dragPauseListeners.size) {
      notifyDragPause({
        type: "cancel",
        outcome: "miss",
        reason,
        tool: state.tool,
        docKind: state.docKind,
        dragKind: host?.drag?.()?.kind || "move",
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
  function onPointerDown(event) {
    if (!event) return;
    if (event.pointerType) lastPType = normalizePointerType(event.pointerType);
    if (event.button != null && event.button !== 0) return;
    if (!isDesignCanvas(event.target)) return;
    if (dragState) cancelDrag("restart");
    if (!attachedDoc) return;
    const t = now();
    const x = Number.isFinite(event.clientX) ? event.clientX : 0;
    const y = Number.isFinite(event.clientY) ? event.clientY : 0;
    const pointerType = normalizePointerType(event.pointerType);
    lastPType = pointerType;
    dragState = {
      pointerId: event.pointerId ?? 0,
      pointerType,
      lastMoveAt: t,
      lastX: x,
      lastY: y,
      moved: false,
      hostDrag: false,
      tool: readTool() || "select",
      docKind: readDocKind(),
      pauseFired: false,
      pauseFiredAt: 0,
      thresholdMs: 0,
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
    const isHostDragging = isRealMoveDrag(host);
    if (isHostDragging && !dragState.hostDrag) {
      dragState.hostDrag = true;
      dragState.tool = readTool() || dragState.tool;
      dragState.docKind = readDocKind();
    }

    if (dragState.pauseFired) {
      dragState.pauseFired = false;
      dragState.pauseFiredAt = 0;
      notifyDragPause({
        type: "reset",
        outcome: "miss",
        tool: dragState.tool,
        docKind: dragState.docKind,
        dragKind: host?.drag?.()?.kind || "move",
        pointerType: dragState.pointerType,
        pointerId: dragState.pointerId,
      });
      if (!dragState || !attachedDoc) return;
    }

    // Zero-timer guarantee: NEVER arm a timer unless a subscriber exists AND a host drag is active.
    if (dragPauseListeners.size > 0 && isHostDragging) {
      if (dragState.thresholdMs === 0) {
        dragState.thresholdMs = estimateDragPauseMs(dragState.tool, dragState.pointerType);
      }
      armPauseTimer(dragState.thresholdMs);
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
    if (dragPauseListeners.size > 0) {
      if (state.pauseFired) {
        notifyDragPause({
          type: "commit",
          outcome: "hit",
          pauseMs,
          leadMs: Math.max(0, t - state.pauseFiredAt),
          thresholdMs: state.thresholdMs,
          tool: state.tool,
          docKind: state.docKind,
          dragKind: host?.drag?.()?.kind || "move",
          pointerType: state.pointerType,
          pointerId: state.pointerId,
        });
      } else if (state.hostDrag && state.thresholdMs > 0) {
        notifyDragPause({
          type: "commit",
          outcome: "late",
          pauseMs,
          leadMs: 0,
          thresholdMs: state.thresholdMs,
          tool: state.tool,
          docKind: state.docKind,
          dragKind: host?.drag?.()?.kind || "move",
          pointerType: state.pointerType,
          pointerId: state.pointerId,
        });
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

  function onVisibilityChange() {
    if (attachedDoc?.hidden || attachedDoc?.visibilityState === "hidden") {
      cancelDrag("hidden");
      clearPrewarmTimer();
    }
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
    if (!state) return;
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
      if (token.cancelled) return;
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

  function onDragPause(listener) {
    if (typeof listener !== "function") return () => {};
    dragPauseListeners.add(listener);
    return () => {
      dragPauseListeners.delete(listener);
      if (dragPauseListeners.size === 0) clearPauseTimer();
    };
  }

  function listen(target, type, handler, capture) {
    if (!target?.addEventListener) return;
    const opts = capture ? {capture: true, passive: true} : {passive: true};
    target.addEventListener(type, handler, opts);
    cleanups.push(() => {
      try { target.removeEventListener(type, handler, capture ? true : false); } catch { /* detached */ }
    });
  }

  function detach() {
    cancelDrag("detach");
    clearPrewarmTimer();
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
    attachedDoc = opts.doc || globalThis.document || null;
    attachedWin = opts.win || attachedDoc?.defaultView || (typeof globalThis.addEventListener === "function" ? globalThis : null);

    if (attachedDoc) {
      listen(attachedDoc, "pointerdown", onPointerDown, true);
      listen(attachedDoc, "pointermove", onPointerMove, true);
      listen(attachedDoc, "pointerup", onPointerUp, true);
      listen(attachedDoc, "pointercancel", onPointerCancel, true);
      listen(attachedDoc, "lostpointercapture", onPointerCancel, true);
      listen(attachedDoc, "visibilitychange", onVisibilityChange, false);
    }
    if (attachedWin && attachedWin !== attachedDoc) {
      listen(attachedWin, "blur", onWindowBlur, false);
      listen(attachedWin, "pagehide", onPageHide, false);
    } else if (attachedDoc) {
      listen(attachedDoc, "blur", onWindowBlur, false);
      listen(attachedDoc, "pagehide", onPageHide, false);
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

if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptiveSensors;
