"use strict";
// WaffleCanvasGPUCore: shared WebGL2 underlay lifecycle, shader/buffer utilities, color parser,
// memory-cap backoff, idle warmup, and compositing used by both PCB and schematic GPU renderers.
// Lazy-loaded via app/lazy.js (zero eager startup cost, headless-safe, no app/packages/ imports).
globalThis.WaffleCanvasGPUCore = (() => {
  const G = globalThis;
  const now = () => G.performance?.now?.() ?? Date.now();
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const MAX_VIEWS = 6, MAX_LOSSES = 4, START_WAIT_MS = 6000, START_GESTURE_MS = 300;
  const HEAD = "#version 300 es\nprecision highp float;\nprecision highp int;\n";
  const FULLSCREEN_VS = HEAD + "void main(){vec2 p=vec2((gl_VertexID&1)==1?3.:-1.,(gl_VertexID&2)==2?3.:-1.);gl_Position=vec4(p,0.,1.);}";

  // Shared across all GPU renderers so switching PCB <-> schematic in a pane never races
  // on I.canvas.style.position or exceeds the global WebGL2 context cap.
  const origPos = new WeakMap();
  const activeContexts = new Set();

  // ------------------------------------------------------------------ CSS color parser
  const rgbaCache = new Map();
  let colorParser = null;
  function rgba(c, alpha = 1) {
    let v = rgbaCache.get(c);
    if (!v) {
      const s = String(c || "").trim();
      let m, r = 0, g = 0, b = 0, a = 1;
      if ((m = /^#([0-9a-f]{3,8})$/i.exec(s))) {
        let h = m[1];
        if (h.length <= 4) h = [...h].map(x => x + x).join("");
        r = parseInt(h.slice(0, 2), 16) / 255;
        g = parseInt(h.slice(2, 4), 16) / 255;
        b = parseInt(h.slice(4, 6), 16) / 255;
        if (h.length === 8) a = parseInt(h.slice(6, 8), 16) / 255;
      } else if ((m = /^rgba?\(([^)]+)\)$/i.exec(s))) {
        const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
        r = p[0] / 255; g = p[1] / 255; b = p[2] / 255;
        if (p.length > 3 && Number.isFinite(p[3])) a = p[3];
      } else if (G.document) {
        try {
          colorParser ??= (typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : G.document.createElement("canvas")).getContext("2d");
          colorParser.fillStyle = "#000";
          colorParser.fillStyle = s;
          const t = colorParser.fillStyle;
          if (t !== s && /^(#|rgb)/.test(t)) {
            v = rgba(t, 1);
            rgbaCache.set(c, v);
            return alpha === 1 ? v : [v[0], v[1], v[2], clamp01(v[3] * alpha)];
          }
        } catch { /* silent: probe */ }
      }
      v = [r, g, b, clamp01(a)];
      if (rgbaCache.size > 512) rgbaCache.clear();
      rgbaCache.set(c, v);
    }
    return alpha === 1 ? v : [v[0], v[1], v[2], clamp01(v[3] * alpha)];
  }

  // ------------------------------------------------------------------ shader & buffer utilities
  function program(gl, [vs, fs]) {
    const p = gl.createProgram(), shaders = [];
    try {
      for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const shader = gl.createShader(type);
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
          throw Error("GPU shader: " + gl.getShaderInfoLog(shader));
        }
        gl.attachShader(p, shader);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw Error("GPU program: " + gl.getProgramInfoLog(p));
      }
      const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(p, i);
        if (info) u[info.name] = gl.getUniformLocation(p, info.name);
      }
      return {p, u, frame: -1, offset: 0, width: 0, height: 0};
    } catch (error) {
      gl.deleteProgram(p);
      throw error;
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
    }
  }
  function setCamUniforms(gl, u, cx, cy, k, wParam, W, H) {
    gl.uniform4f(u.u_cam, cx, cy, k, wParam);
    gl.uniform2f(u.u_res, W, H);
  }
  function createVAO(gl, vbo, stbo, layout, stLoc, stSize, stType, stDiv, stStride = 0) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    for (const [loc, size, type, norm, stride, off, div] of layout) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, norm, stride, off);
      if (div) gl.vertexAttribDivisor(loc, div);
    }
    if (stbo != null) {
      gl.bindBuffer(gl.ARRAY_BUFFER, stbo);
      gl.enableVertexAttribArray(stLoc);
      gl.vertexAttribPointer(stLoc, stSize, stType, false, stStride, 0);
      if (stDiv) gl.vertexAttribDivisor(stLoc, stDiv);
    }
    gl.bindVertexArray(null);
    return vao;
  }
  function uploadSimpleBuffer(gl, b, layout, stLoc, stType, stBytes = 1) {
    if (!b.n) return 0;
    let bytes = 0;
    if (!b.vao) {
      b.vbo = gl.createBuffer();
      b.stbo = gl.createBuffer();
      b.vao = createVAO(gl, b.vbo, b.stbo, layout, stLoc, 1, stType, b.kind === "tri" ? 0 : 1, stBytes);
    }
    if (b.n > b.glCap) {
      const cap = b.glCap ? b.cap : Math.min(b.cap, b.n + 64);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, b.f.subarray(0, cap * b.stride), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
      gl.bufferData(gl.ARRAY_BUFFER, b.st.subarray(0, cap), gl.DYNAMIC_DRAW);
      b.glCap = cap;
      b.dirtyFrom = b.dirtyTo = 0;
      b.stFrom = b.stTo = 0;
      bytes = cap * (b.stride * 4 + stBytes);
    } else {
      if (b.dirtyTo > b.dirtyFrom) {
        const len = (b.dirtyTo - b.dirtyFrom) * b.stride;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, b.dirtyFrom * b.stride * 4, b.f, b.dirtyFrom * b.stride, len);
        bytes += len * 4;
        b.dirtyFrom = b.dirtyTo = 0;
      }
      if (b.stTo > b.stFrom) {
        const len = b.stTo - b.stFrom;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, b.stFrom * stBytes, b.st, b.stFrom, len);
        bytes += len * stBytes;
        b.stFrom = b.stTo = 0;
      }
    }
    return bytes;
  }
  function freeSimpleBuffer(gl, b) {
    if (!b) return;
    if (gl) {
      if (b.vao) gl.deleteVertexArray(b.vao);
      if (b.vbo) gl.deleteBuffer(b.vbo);
      if (b.stbo) gl.deleteBuffer(b.stbo);
    }
    b.vao = b.vbo = b.stbo = null;
    b.f = b.st = null;
    b.n = b.cap = b.dead = b.glCap = b.dirtyFrom = b.dirtyTo = b.stFrom = b.stTo = 0;
  }

  // ------------------------------------------------------------------ underlay surface & context lifecycle
  const visible = () => WafflePower.visible() && G.document?.visibilityState !== "hidden";
  const hasVisibleSiblingGpu = (I, selfCanvas) => {
    const parent = I?.canvas?.parentNode;
    if (!parent?.querySelectorAll) return false;
    for (const el of parent.querySelectorAll("canvas.atrium-gpu-board")) {
      if (el !== selfCanvas && el.style?.display !== "none") return true;
    }
    return false;
  };
  function createCanvas(docEl, powerPreference, strict, {alpha = false, stencil = false, className = "atrium-gpu-board"} = {}) {
    const canvas = docEl.createElement("canvas");
    canvas.width = canvas.height = 1;
    canvas.className = className;
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;pointer-events:none;display:none";
    const gl = canvas.getContext("webgl2", {
      alpha: !!alpha, antialias: true, stencil: !!stencil, depth: false,
      premultipliedAlpha: true, preserveDrawingBuffer: false,
      powerPreference, failIfMajorPerformanceCaveat: strict
    });
    return gl ? {canvas, gl} : null;
  }
  function showSurface(I, st) {
    if (!st.shown) {
      if (!origPos.has(I.canvas)) origPos.set(I.canvas, I.canvas.style.position || "");
      st.canvas.style.display = "block";
      I.canvas.style.position = "relative";
      st.shown = true;
    }
  }
  function hideSurface(I, st) {
    st.baseReused = false;
    st.redrawBase = null;
    if (!st.shown) return;
    if (st.canvas) st.canvas.style.display = "none";
    if (I?.canvas && !hasVisibleSiblingGpu(I, st.canvas)) {
      I.canvas.style.position = origPos.has(I.canvas) ? origPos.get(I.canvas) : (st.position || "");
    }
    st.shown = false;
  }
  function place(I, st, width, height, resizing, onResize, onViewSizeChange) {
    const c = I.canvas, g = st.canvas, W = c.width, H = c.height;
    if (W > g.width || H > g.height || (!resizing && (g.width !== W || g.height !== H))) {
      const room = (n, max) => resizing ? Math.min(max, n + (n >> 2)) : n;
      G.WaffleCanvas.resizeBacking(g, room(W, st.maxW), room(H, st.maxH));
      st.backingValid = false;
      st.baseReused = false;
      st.redrawBase = null;
      onResize?.(st);
    }
    if (!st.backingValid) {
      if (st.gl.drawingBufferWidth !== g.width || st.gl.drawingBufferHeight !== g.height) return false;
      st.backingValid = true;
    }
    const left = I.placedLeft ?? c.offsetLeft, top = I.placedTop ?? c.offsetTop;
    const key = g.width + "x" + g.height + "/" + W + "x" + H + "/" + width + "x" + height + "/" + left + "," + top;
    if (st.place !== key) {
      if (st.place.split("/")[1] !== W + "x" + H) {
        st.baseReused = false;
        st.redrawBase = null;
        onViewSizeChange?.(st);
      }
      st.place = key;
      const kx = width / W, ky = height / H, right = (g.width - W) * kx, above = (g.height - H) * ky;
      g.style.left = left + "px";
      g.style.top = top - above + "px";
      g.style.width = g.width * kx + "px";
      g.style.height = g.height * ky + "px";
      g.style.clipPath = right || above ? "inset(" + above + "px " + right + "px 0 0)" : "";
    }
    showSurface(I, st);
    return true;
  }
  function detachListeners(st) {
    if (!st.listeners || !st.canvas) return;
    st.canvas.removeEventListener?.("webglcontextlost", st.listeners.lost);
    st.canvas.removeEventListener?.("webglcontextrestored", st.listeners.restored);
    st.listeners = null;
  }
  function releaseCanvasAndGl(st) {
    detachListeners(st);
    activeContexts.delete(st);
    const gl = st.gl, c = st.canvas;
    st.gl = null;
    st.canvas = null;
    if (c) {
      c.remove();
      WaffleCanvas.resizeBacking(c, 1, 1);
    }
    if (gl) {
      try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ }
    }
  }
  function listen(I, st, {views, maxLosses = MAX_LOSSES, onLost, onDisable, repaint}) {
    detachListeners(st);
    const c = st.canvas;
    const onLostEv = e => {
      if (views.get(I) !== st || st.canvas !== c || st.off) return;
      e.preventDefault();
      st.lost = true;
      st.losses++;
      onLost(I, st);
      if (st.losses > maxLosses) {
        st.off = "the WebGL context was lost " + st.losses + " times";
        onDisable?.(I, st);
        releaseCanvasAndGl(st);
      }
      I.surfacesLost?.();
      G.WaffleCanvasFast?.invalidate?.(I);
      repaint(I);
    };
    const onRestoredEv = () => {
      if (views.get(I) !== st || st.canvas !== c || st.off) return;
      st.lost = false;
      st.restoring = true;
      repaint(I);
    };
    st.listeners = {lost: onLostEv, restored: onRestoredEv};
    c.addEventListener("webglcontextlost", onLostEv);
    c.addEventListener("webglcontextrestored", onRestoredEv);
  }
  function restoreCanvas(I, st, {canvasOpts, listenOpts, clearOldState, init}) {
    const old = st.canvas, oldGl = st.gl;
    const docEl = I.canvas?.ownerDocument || old?.ownerDocument || G.document;
    const made = docEl ? createCanvas(docEl, st.powerPreference, st.strict, canvasOpts) : null;
    if (!made) {
      clearOldState?.(st);
      releaseCanvasAndGl(st);
      throw Error("no WebGL2 context");
    }
    // Old context is already lost: clear JS-side references without calling gl.delete* on the new context.
    clearOldState?.(st);
    detachListeners(st);
    if (old?.isConnected) old.replaceWith(made.canvas);
    else if (I.canvas?.parentNode) I.canvas.parentNode.insertBefore(made.canvas, I.canvas);
    if (old) WaffleCanvas.resizeBacking(old, 1, 1);
    st.canvas = made.canvas;
    st.gl = made.gl;
    st.shown = false;
    st.place = "";
    st.lost = false;
    st.baseReused = false;
    st.redrawBase = null;
    activeContexts.add(st);
    listen(I, st, listenOpts);
    try { oldGl?.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ }
    try {
      init(st);
    } catch (e) {
      // Failed on the new context: clean up new canvas/gl without touching old handles.
      releaseCanvasAndGl(st);
      throw e;
    }
  }
  function destroyView(I, views, {cancelPrep, onHide, freeGl}) {
    cancelPrep?.(I);
    const st = views.get(I);
    if (!st) return;
    views.delete(I);
    onHide?.(I, st);
    hideSurface(I, st);
    freeGl?.(st);
    releaseCanvasAndGl(st);
  }

  // ------------------------------------------------------------------ memory-cap backoff & warmup
  const memoryLimit = (n, cap, noun = "this view") =>
    noun + " needs " + Math.ceil(n / 1048576) + " MB of GPU memory (limit " + Math.round(cap / 1048576) + " MB)";
  const sameMemoryView = (over, doc, cap, w, h) => over?.doc === doc && over.cap === cap && over.w === w && over.h === h;
  function rejectMemory(I, st, doc, reason, cap, kind, cleanup) {
    const {width: w, height: h} = I.canvas, c = I.cache;
    const prior = sameMemoryView(st.memoryRetry, doc, cap, w, h) ? st.memoryRetry : null;
    const delay = Math.min(8000, (prior?.delay || 250) * 2);
    st.over = {
      doc, cap, w, h, kind, reason, rev: c?.rev, to: c?.rev,
      items: c?.all?.length || 0, shrink: 0, delay, retryAt: now() + delay,
      triedShrink: prior?.triedShrink
    };
    st.memoryRetry = null;
    cleanup?.(I, st);
    if (st.canvas) WaffleCanvas.resizeBacking(st.canvas, 1, 1);
    st.backingValid = false;
    return false;
  }
  function retryMemory(st, c, cap, w, h, time, transient, forceRetry = false) {
    const over = st.over;
    if (!over) return true;
    const same = sameMemoryView(over, c.doc, cap, w, h);
    if (same) {
      if (transient || over.kind === "viewport") return false;
      if (!forceRetry) {
        const shrank = over.items - (c.all?.length || 0) >= Math.max(1, over.items / 8) ||
          (c.rev === over.to && over.shrink >= 32);
        if (time < over.retryAt) {
          if (!shrank || over.triedShrink) return false;
          over.triedShrink = true;
        } else if (over.kind === "cap" && over.rev === c.rev && !shrank) return false;
      }
    }
    st.memoryRetry = same ? over : null;
    st.over = null;
    st.checkMemory = true;
    return true;
  }
  function queuePrepare(preparing, I, doc, {visible: isVisible, wanted, decision, prepare, repaint, docIdOf}) {
    if (preparing.has(I)) return;
    const host = G.WaffleNavHost, idle = G.WaffleIdle;
    const active = () => {
      if (!isVisible() || !I.canvas?.isConnected || I.cache?.doc !== doc || !wanted()) return false;
      const panes = host?.panes?.();
      const id = docIdOf ? docIdOf(I, doc) : doc.id;
      return !panes || panes.some(p => p.canvas === I.canvas && !p.covered && p.docId === id);
    };
    const wait = {since: now(), moved: -Infinity};
    const cancel = () => { preparing.get(I)?.cancel(); preparing.delete(I); };
    const queue = () => {
      const id = idle ? idle.idle(run) : setTimeout(run, 0);
      preparing.set(I, {doc, wait, cancel: idle ? () => idle.cancel(id) : () => clearTimeout(id)});
    };
    const run = deadline => {
      preparing.delete(I);
      if (!active()) return;
      const folder = host?.folderProject?.();
      if (folder?.pendingWrites > 0) {
        const isCurrent = () => active() && host.folderProject() === folder;
        const offSave = folder.on(event => {
          if (event !== "saving" || folder.pendingWrites > 0) return;
          cancel();
          if (isCurrent()) queue();
        });
        const checkPane = () => { if (!isCurrent()) cancel(); };
        const offPane = ["document", "panes", "replace"].map(event => host.on?.(event, checkPane));
        preparing.set(I, {doc, wait, cancel() { offSave(); for (const off of offPane) off?.(); }});
        return;
      }
      if (deadline?.didTimeout) {
        const t = now();
        if (t - wait.since < START_WAIT_MS || t - wait.moved < START_GESTURE_MS || host?.drag?.()) {
          queue();
          return;
        }
      }
      let ok = false;
      try { ok = prepare(decision()) !== false; } catch { /* silent: optional-cache */ }
      if (ok) repaint(I);
    };
    queue();
  }

  // ------------------------------------------------------------------ shared diagnostics & readback
  function composite(I, views, beforeDraw) {
    const [V, st] = I ? [I, views.get(I)] : [...views].find(([, s]) => s.shown) || [...views][0] || [];
    if (!st || !st.shown || st.lost || !st.gl || st.gl.isContextLost?.()) return null;
    if (beforeDraw) beforeDraw(st);
    else if (st.baseReused && st.redrawBase && st.scene) {
      st.redrawBase();
      st.baseReused = false;
    }
    if (st.gl.isContextLost?.()) return null;
    const W = V.canvas.width, H = V.canvas.height;
    if (!(W > 0 && H > 0) || !st.canvas || st.canvas.width < W || st.canvas.height < H) return null;
    const docEl = V.canvas.ownerDocument || G.document;
    const c = docEl.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d");
    g.drawImage(st.canvas, 0, st.canvas.height - H, W, H, 0, 0, W, H);
    g.drawImage(V.canvas, 0, 0);
    return c;
  }
  function finish(I, views) {
    const st = I ? views.get(I) : views.values().next().value;
    if (st && !st.lost && st.shown && !st.baseReused && st.gl && !st.gl.isContextLost?.()) {
      st.gl.readPixels(0, 0, 1, 1, st.gl.RGBA, st.gl.UNSIGNED_BYTE, new Uint8Array(4));
    }
  }
  function loseContext(I, views, restoreAfterMs) {
    const st = I ? views.get(I) : views.values().next().value;
    const ext = st?.gl?.getExtension?.("WEBGL_lose_context");
    if (!ext) return false;
    ext.loseContext();
    if (restoreAfterMs != null) {
      setTimeout(() => { try { ext.restoreContext(); } catch { /* silent: best-effort-cleanup */ } }, restoreAfterMs);
    }
    return true;
  }
  function status(I, views, {decision, visible: isVisible, wanted, failed, failReason, force, maxViews = MAX_VIEWS, noun = "views", deviceOf}) {
    const d = decision() || {mode: "auto", use: false, reason: "", device: ""};
    const st = I ? views.get(I) : [...views.values()].find(s => s.shown) || views.values().next().value;
    const onScreen = isVisible();
    let reason = d.reason;
    const atLimit = !st && activeContextCount() >= maxViews;
    if (!onScreen) reason = "the editor window is hidden";
    else if (failed) reason = failReason;
    else if (force === false) reason = "turned off for this session";
    else if (st?.off) reason = st.off;
    else if (st?.lost || st?.restoring) reason = "the WebGL context was lost; it is being restored";
    else if (st?.over) reason = st.over.reason;
    else if (atLimit) reason = "more than " + maxViews + " " + noun;
    const gpu = onScreen && wanted() && !st?.off && !st?.lost && !st?.restoring && !st?.over && !atLimit && (!!st?.shown || !st);
    const device = d.device || (onScreen && st && deviceOf ? deviceOf(I, st) : "") || "";
    return {renderer: gpu ? "gpu" : "2d", reason: gpu ? "" : reason, device, mode: d.mode, forced: force, shown: !!st?.shown};
  }
  function activeContextCount() {
    for (const st of [...activeContexts]) if (st.off || !st.gl) activeContexts.delete(st);
    return activeContexts.size;
  }

  return Object.freeze({
    MAX_VIEWS, MAX_LOSSES, START_WAIT_MS, START_GESTURE_MS,
    HEAD, FULLSCREEN_VS,
    rgba, program, setCamUniforms, createVAO, uploadSimpleBuffer, freeSimpleBuffer,
    visible, createCanvas, showSurface, hideSurface, place,
    detachListeners, releaseCanvasAndGl, listen, restoreCanvas, destroyView,
    registerContext: st => activeContexts.add(st),
    unregisterContext: st => activeContexts.delete(st),
    activeContextCount,
    memoryLimit, sameMemoryView, rejectMemory, retryMemory, queuePrepare,
    composite, finish, loseContext, status
  });
})();
