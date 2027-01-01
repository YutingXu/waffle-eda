"use strict";
// Unit tests for #596 GPU renderer fixes in app/shell/canvas-host/canvas-gpu.js and canvas.js:
//   (a) detached-canvas render() falls back to 2D for that canvas without setting global failed;
//   (b) boxDrag at rest reuses the exact WebGL base frame and invalidates on view/board/layer/theme/pour/selection/wire change;
//   (c) props-5k selection: states() has no <= 64 cliff, overlayKey() is O(1) without joining 5,000 IDs,
//       overlayWorld() batches selection boxes into one stroke with viewport culling, and track edit handles
//       skip per-segment draw splits past PCB.trackHandleLimit (64) on both GPU and 2D;
//   (d) fitZoom pour LOD stability: camera gestures reuse already-uploaded pour fans within chordal tolerance
//       without repeatedly rebuilding/re-uploading across zoom scales, settle restores exact LOD, deep continuous
//       zoom-in upgrades cleanly, and pour edits/repours/patches invalidate immediately.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("model.js"));
require(appFile("pcb-appearance.js"));
require(appFile("resolved-geometry-curves.js"));
require(appFile("shared/encoding-crypto/base64.js"));
require(appFile("shared/geometry-graphics/geometry.js"));
require(appFile("shared/geometry-graphics/path-record.js"));
require(appFile("kernel/geometry/pcb-pours.js"));
require(appFile("shell/canvas-host/pour-paint.js"));

const gpuCode = fs.readFileSync(process.argv[2] || path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8");
const sceneExport = "{render, damage, stats,";
assert.ok(gpuCode.includes(sceneExport));

function makeMockGL(counters) {
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, ACTIVE_UNIFORMS: 5,
    ARRAY_BUFFER: 6, ELEMENT_ARRAY_BUFFER: 7, DYNAMIC_DRAW: 8, STATIC_DRAW: 9, STREAM_DRAW: 10,
    FLOAT: 11, SHORT: 12, UNSIGNED_BYTE: 13, UNSIGNED_SHORT: 14, UNSIGNED_INT: 15,
    TRIANGLES: 16, TRIANGLE_STRIP: 17, TEXTURE_2D: 18, TEXTURE0: 19, TEXTURE1: 20,
    RGBA: 21, RGBA8: 22, RED: 23, R8: 24, NEAREST: 25, LINEAR: 26, CLAMP_TO_EDGE: 27,
    TEXTURE_MIN_FILTER: 28, TEXTURE_MAG_FILTER: 29, TEXTURE_WRAP_S: 30, TEXTURE_WRAP_T: 31,
    FRAMEBUFFER: 32, COLOR_ATTACHMENT0: 33, FRAMEBUFFER_COMPLETE: 34,
    DEPTH_TEST: 35, CULL_FACE: 36, BLEND: 37, FUNC_ADD: 38, MAX: 39, ONE: 40, ONE_MINUS_SRC_ALPHA: 41,
    STENCIL_TEST: 42, ALWAYS: 43, EQUAL: 44, KEEP: 45, INVERT: 46, ZERO: 47, REPLACE: 48,
    COLOR_BUFFER_BIT: 1, STENCIL_BUFFER_BIT: 2, MAX_VIEWPORT_DIMS: 49, MAX_TEXTURE_SIZE: 50,
    MAX_RENDERBUFFER_SIZE: 51, RENDERER: 52, NO_ERROR: 0, UNPACK_ALIGNMENT: 53,
    drawingBufferWidth: 400, drawingBufferHeight: 300,
    isContextLost: () => false,
    getExtension: () => null,
    getParameter: p => p === 49 ? [4096, 4096] : p === 50 || p === 51 ? 4096 : "MockGL",
    getError: () => 0,
    createProgram: () => ({}), deleteProgram() {}, createShader: () => ({}), deleteShader() {},
    shaderSource() {}, compileShader() {}, attachShader() {}, linkProgram() {},
    getShaderParameter: () => true, getProgramParameter: (_, p) => p === 5 ? 0 : true,
    getActiveUniform: () => ({name: "u"}), getUniformLocation: () => ({}),
    createVertexArray: () => ({}), deleteVertexArray() {}, bindVertexArray() {},
    createBuffer: () => ({}), deleteBuffer() {}, bindBuffer() {}, bufferData() {}, bufferSubData() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture: () => ({}), deleteTexture() {}, activeTexture() {}, bindTexture() {},
    texImage2D() {}, texStorage2D() {}, texParameteri() {}, pixelStorei() {}, generateMipmap() {},
    createFramebuffer: () => ({}), deleteFramebuffer() {}, bindFramebuffer() {}, framebufferTexture2D() {},
    checkFramebufferStatus: () => 34,
    viewport() {}, disable() {}, enable() {}, blendEquation() {}, blendFunc() {},
    colorMask() {}, stencilMask() {}, stencilFunc() {}, stencilOp() {}, clearColor() {}, clearStencil() {},
    useProgram() {}, uniform1f() {}, uniform1i() {}, uniform2f() {}, uniform3f() {}, uniform4f() {},
    drawArrays() { counters.drawArrays++; },
    drawElements() { counters.drawElements++; },
    drawArraysInstanced() { counters.drawInstanced++; },
    clear() { counters.clears++; },
    readPixels() { counters.readPixels++; },
    flush() {},
    fenceSync: () => null,
  };
  return gl;
}

function makeCanvas2D(w = 400, h = 300, {isConnected = true, parentNode = {}} = {}) {
  const ctxCalls = {save: 0, restore: 0, stroke: 0, rect: 0, clearRect: 0, drawImage: 0};
  const stack = [];
  const canvas = {
    width: w, height: h, isConnected, parentNode, style: {}, offsetLeft: 0, offsetTop: 0,
    ownerDocument: null,
    getContext() { return ctx; },
    addEventListener() {}, remove() { this.isConnected = false; }, setAttribute() {},
  };
  const ctx = {
    canvas, globalAlpha: 1, globalCompositeOperation: "source-over", strokeStyle: "", lineWidth: 1, lineCap: "butt",
    setTransform() {}, beginPath() {},
    save() {
      ctxCalls.save++;
      stack.push({globalAlpha: this.globalAlpha, globalCompositeOperation: this.globalCompositeOperation, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth, lineCap: this.lineCap});
    },
    restore() {
      ctxCalls.restore++;
      const s = stack.pop();
      if (s) Object.assign(this, s);
    },
    stroke() { ctxCalls.stroke++; },
    rect() { ctxCalls.rect++; },
    clip() {},
    clearRect() { ctxCalls.clearRect++; },
    drawImage() { ctxCalls.drawImage++; },
  };
  return {canvas, ctx, ctxCalls};
}

function makeGPUContext({pours = false} = {}) {
  const glCounters = {clears: 0, drawArrays: 0, drawElements: 0, drawInstanced: 0, readPixels: 0};
  const gl = makeMockGL(glCounters);
  const createdCanvases = [];
  const docObj = {
    visibilityState: "visible",
    createElement(tag) {
      assert.equal(tag, "canvas");
      const {canvas, ctx} = makeCanvas2D(400, 300, {isConnected: true, parentNode: {}});
      canvas.ownerDocument = docObj;
      canvas.getContext = kind => {
        if (kind === "webgl2") return gl;
        return ctx;
      };
      createdCanvases.push(canvas);
      return canvas;
    },
  };
  let clock = 100, nextTimer = 1;
  const timers = new Map();
  const world = {
    Waffle, WaffleLayers, WafflePCBAppearance, WaffleGeometryCurves, WaffleResolvedLand,
    performance: {now: () => (clock += 1)},
    WaffleCanvas: {
      monoFont: "monospace",
      resizeBacking(c, w, h) { c.width = w; c.height = h; gl.drawingBufferWidth = w; gl.drawingBufferHeight = h; },
      eachGridLine() {},
      tint: a => a,
      lightInk: () => false,
    },
    WaffleCanvasGPUPref: {decision: () => ({use: true, mode: "auto", device: "MockGPU"})},
    WafflePower: {visible: () => true, efficient: () => true, onChange() {}},
    WebGL2RenderingContext() {},
    document: docObj,
    setTimeout(fn, ms) { const id = nextTimer++; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  if (pours) {
    world.WafflePCBPours = WafflePCBPours;
    world.WafflePourPaint = WafflePourPaint;
  }
  const sandbox = vm.createContext(world);
  vm.runInContext(gpuCode.replace(sceneExport, "{render, damage, stats, views, update, build, states, overlayKey, overlayWorld, draw, buffer, push, upload, ringSides, fanOf, writeGlyphSDF, glyphCell, glyphAtlas, airwires, CAPTION,"), sandbox);
  return {GPU: sandbox.WaffleCanvasGPU, gl, glCounters, docObj, createdCanvases, world, timers};
}

function makeView(doc, defs, docObj, {isConnected = true, parentNode = {}, wires = null} = {}) {
  const {canvas, ctx, ctxCalls} = makeCanvas2D(400, 300, {isConnected, parentNode});
  canvas.ownerDocument = docObj;
  if (parentNode) parentNode.insertBefore = () => {};
  const cache = {
    doc, defs, rev: 1, all: doc.items,
    byId: new Map(doc.items.map(i => [i.id, i])),
    boxes: new Map(doc.items.map(i => [i, i.points ? [i.points[0][0], i.points[0][1], i.points[1][0], i.points[1][1]] : [i.x - .5, i.y - .5, i.x + .5, i.y + .5]])),
    bounds: [-10, -10, 100, 100],
  };
  let cam = [10, 10, 4, false, 400, 300, 1];
  const calls = {paintTop: 0, drawAirwires: 0, drawBoard: 0};
  const I = {
    canvas, ctx, cache, ctxCalls, calls,
    cam: () => cam,
    setCam: next => { cam = next; },
    sync: () => cache,
    boardTransform() {},
    worldToScreen: ([x, y]) => [x * cam[2], y * cam[2]],
    artworkViewport: () => [-50, -50, 150, 150],
    pourFrame: () => ({state: "none", pours: I.pours}),
    pours: null,
    airwireConnectivity: () => I.wires ? {airwires: I.wires} : null,
    wires,
    drawAirwires() { calls.drawAirwires++; },
    paintTop() { calls.paintTop++; },
    exposedPanStrips: () => [[0, 0, 10, 10]],
    withCamera(_cx, _cy, _s, fn) { fn(); },
    drawBoard() { calls.drawBoard++; },
    repaint() {},
  };
  return I;
}

// ------------------------------------------------------------------ (a) detached-canvas GPU-kill bug
{
  const {GPU, docObj} = makeGPUContext();
  const doc = {id: "b1", kind: "pcb", outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items: [
    {id: "v1", kind: "via", layer: "Multi", x: 5, y: 5, diameter: .8, drill: .4},
  ]};
  const defs = new Map();
  const onscreen = makeView(doc, defs, docObj, {isConnected: true, parentNode: {}});
  const detached = makeView(doc, defs, docObj, {isConnected: false, parentNode: null});
  const unparented = makeView(doc, defs, docObj, {isConnected: true, parentNode: null});

  // Warm the onscreen pane on GPU.
  assert.equal(GPU.render(onscreen, doc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false}, false), true);
  assert.equal(GPU.status(onscreen).renderer, "gpu");
  assert.equal(GPU.failed(), false);

  // perf-pour.js reference canvas: detached canvas with {noReuse: true, reuseBase: false}.
  assert.equal(GPU.render(detached, doc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false}, false), false,
    "detached canvas must fall back to 2D");
  assert.equal(GPU.failed(), false, "detached canvas must NOT set global failed");
  assert.equal(GPU.status(onscreen).renderer, "gpu", "onscreen pane stays on GPU");
  assert.equal(GPU.status().renderer, "gpu", "global status stays on GPU");
  assert.equal(GPU.hasView(onscreen), true, "onscreen pane WebGL view is untouched");
  assert.equal(GPU.hasView(detached), false, "detached canvas acquires no WebGL view");

  // Also check detached with reuseBase: true (idle-prep path) and connected-without-parentNode.
  assert.equal(GPU.render(detached, doc, defs, {reuseBase: true, layer: "Top"}, false), false);
  assert.equal(GPU.render(unparented, doc, defs, {noReuse: true, reuseBase: false, layer: "Top"}, false), false);
  assert.equal(GPU.failed(), false, "missing parentNode must NOT set global failed");
  assert.equal(GPU.status(onscreen).renderer, "gpu");

  // Onscreen pane still renders on GPU after detached renders.
  assert.equal(GPU.render(onscreen, doc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false}, false), true);
  console.log("ok - detached canvas falls back to 2D without killing GPU for connected panes");
}

// ------------------------------------------------------------------ (b) boxDrag reuseBase at rest & invalidation
{
  const {GPU, glCounters, docObj} = makeGPUContext();
  const doc = {id: "b2", kind: "pcb", grid: 1, origin: [0, 0], outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items: [
    {id: "v1", kind: "via", layer: "Multi", x: 5, y: 5, diameter: .8, drill: .4},
    {id: "t1", kind: "track", layer: "Top", width: .2, points: [[1, 1], [10, 1]]},
  ]};
  const defs = new Map();
  const wiresA = [{net: "N1", from: [1, 1], to: [5, 5]}];
  const I = makeView(doc, defs, docObj, {wires: wiresA});
  const baseOpts = {layer: "Top", layerMode: "all", grid: false, origin: false, showUnrouted: true, reuseBase: false, noReuse: true};

  // Frame 1: exact GPU render (cold).
  assert.equal(GPU.render(I, doc, defs, baseOpts, false), true);
  assert.equal(glCounters.clears, 1, "initial exact frame draws WebGL board once");
  assert.equal(I.calls.paintTop, 1);
  assert.equal(I.calls.drawAirwires, 1);

  // Frames 2..20: marquee boxDrag at rest (reuseBase: true, changing marquee & pointer each frame).
  // Also simulate a dirty 2D context mutation inside paintTop() to prove overlayTop() isolates state.
  let seenAlpha = [];
  I.paintTop = () => {
    I.calls.paintTop++;
    seenAlpha.push(I.ctx.globalAlpha);
    I.ctx.globalAlpha = 0.25;
    I.ctx.lineCap = "round";
  };
  for (let step = 1; step <= 19; step++) {
    const dragOpts = {...baseOpts, noReuse: false, reuseBase: true,
      pointer: [step, step], marquee: {from: [0, 0], to: [step, step]}};
    assert.equal(GPU.render(I, doc, defs, dragOpts, false), true);
    GPU.finish(I);
  }
  assert.equal(glCounters.clears, 1, "boxDrag at rest reuses cached WebGL base frame with 0 GL redraws");
  assert.equal(glCounters.readPixels, 0, "finish() skips GL readPixels stall when WebGL base was reused");
  assert.equal(I.calls.paintTop, 20, "marquee overlay repaints every boxDrag frame");
  assert.equal(I.calls.drawAirwires, 20, "airwires stroke directly from Path2D cache without lossy offscreen copy");
  assert.ok(seenAlpha.every(a => a === 1), "overlayTop() never leaks dirty globalAlpha into the next reuseBase frame");
  assert.equal(GPU.stats(I).baseReuses, 19);

  // composite() after reuseBase redraws WebGL once so readback is valid even with preserveDrawingBuffer: false.
  const comp = GPU.composite(I);
  assert.ok(comp, "composite returns a canvas");
  assert.equal(glCounters.clears, 2, "composite() refreshes WebGL backing after baseReuse");

  // Re-establish baseReuse, then verify every invalidation trigger forces a fresh WebGL draw.
  const expectInvalidates = (label, mutate, nextOpts = {}) => {
    const before = glCounters.clears;
    mutate();
    const opts = {...baseOpts, noReuse: false, reuseBase: true, ...nextOpts};
    assert.equal(GPU.render(I, doc, defs, opts, false), true);
    assert.equal(glCounters.clears, before + 1, label + " invalidates reuseBase and redraws WebGL");
    // Next identical reuseBase frame reuses again.
    assert.equal(GPU.render(I, doc, defs, {...opts, pointer: [9, 9]}, false), true);
    assert.equal(glCounters.clears, before + 1, label + " re-enters reuseBase on the following stationary frame");
  };

  expectInvalidates("camera pan", () => I.setCam([12, 10, 4, false, 400, 300, 1]));
  expectInvalidates("board revision edit", () => { I.cache.rev++; });
  expectInvalidates("board docSig cutout edit", () => { I.cache.docSig = "cutout-v2"; });
  expectInvalidates("layer visibility", () => {}, {hidden: new Set(["Bottom"])});
  expectInvalidates("visibleLayers filter", () => {}, {visibleLayers: ["Top"]});
  expectInvalidates("active layer change", () => {}, {layer: "Bottom"});
  expectInvalidates("selection change", () => {}, {selected: "v1", selectedIds: new Set(["v1"])});
  expectInvalidates("pour list change", () => { I.pours = []; });
  expectInvalidates("airwire connectivity update", () => { I.wires = [{net: "N1", from: [1, 1], to: [6, 6]}]; });
  expectInvalidates("appearance / theme change", () => {
    const prev = WafflePCBAppearance.system.board;
    WafflePCBAppearance.setSystem("board", prev === "#112233" ? "#223344" : "#112233");
    WafflePCBAppearance.setSystem("board", prev);
  });
  expectInvalidates("connection ink change", () => {
    const prev = WafflePCBAppearance.system.connection;
    WafflePCBAppearance.setSystem("connection", prev === "#334455" ? "#556677" : "#334455");
    WafflePCBAppearance.setSystem("connection", prev);
  });

  // Adversarial 1: gesture frame at camB overwrites st.canvas + arms st.idle; returning to camA
  // with reuseBase: true before st.idle settles must NOT reuse stale camB WebGL backing.
  {
    const camA = I.cam().slice();
    const restOpts = {...baseOpts, noReuse: false, reuseBase: true};
    assert.equal(GPU.render(I, doc, defs, restOpts, false), true);
    const beforeGesture = glCounters.clears;
    I.setCam([camA[0] + 5, camA[1], camA[2], false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, restOpts, true), true);
    assert.equal(glCounters.clears, beforeGesture + 1, "gesture at camB draws camB into WebGL backing");
    I.setCam(camA);
    assert.equal(GPU.render(I, doc, defs, restOpts, false), true);
    assert.equal(glCounters.clears, beforeGesture + 2, "returning to camA while st.idle is armed redraws WebGL instead of reusing camB");
  }

  // Adversarial 2: resize gesture grows WebGL backing, then shrinking back to original 400x300
  // clears the WebGL drawing buffer in place() -> must redraw, not leave a blank transparent board.
  {
    const camA = I.cam().slice();
    const restOpts = {...baseOpts, noReuse: false, reuseBase: true};
    assert.equal(GPU.render(I, doc, defs, restOpts, false), true);
    const beforeResize = glCounters.clears;
    I.canvas.width = 450; I.canvas.height = 300;
    I.setCam([camA[0], camA[1], camA[2], false, 450, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, restOpts, true), true);
    assert.equal(glCounters.clears, beforeResize + 1, "resize gesture draws grown backing");
    I.canvas.width = 400; I.canvas.height = 300;
    I.setCam(camA);
    assert.equal(GPU.render(I, doc, defs, restOpts, false), true);
    assert.equal(glCounters.clears, beforeResize + 2, "shrinking back to original size clears backing in place() and must redraw WebGL");
  }

  // Explicit noReuse: true and reuseBase: false always draw fresh.
  const beforeNoReuse = glCounters.clears;
  assert.equal(GPU.render(I, doc, defs, {...baseOpts, noReuse: true, reuseBase: true}, false), true);
  assert.equal(glCounters.clears, beforeNoReuse + 1, "noReuse: true bypasses reuseBase");
  assert.equal(GPU.render(I, doc, defs, {...baseOpts, noReuse: false, reuseBase: false}, false), true);
  assert.equal(glCounters.clears, beforeNoReuse + 2, "reuseBase: false bypasses reuseBase");
  console.log("ok - boxDrag at rest reuses base frame and invalidates on every state change");
}

// ------------------------------------------------------------------ (c) props-5k scaling
{
  const {GPU, glCounters, docObj} = makeGPUContext();
  const N = 10000, SEL = 5000;
  const items = [];
  for (let i = 0; i < N; i++) {
    if (i % 2 === 0) items.push({id: "v" + i, kind: "via", layer: "Multi", x: i < 200 ? (i % 20) * 2 : 500 + i, y: i < 200 ? Math.floor(i / 20) * 2 : 500, diameter: .6, drill: .3});
    else items.push({id: "t" + i, kind: "track", layer: "Top", width: .2, points: [[0, i * .01], [5, i * .01]]});
  }
  const doc = {id: "b3", kind: "pcb", outline: [[0, 0], [100, 0], [100, 100], [0, 100]], items};
  const defs = new Map();
  const I = makeView(doc, defs, docObj);
  const st = {gl: {}, stats: {updates: 0}, parked: new Map()};
  const S = GPU.update(st, I.cache, "Top");

  // 1. states() with 5,000 selected objects has no <= 64 cliff.
  const tint = {key: "", byNet: null};
  const emptyOpts = {selected: null, selectedIds: new Set()};
  const initVisited = GPU.states(S, emptyOpts, tint);
  assert.ok(initVisited >= N, "initial states() scans all slots");

  const fiveK = new Set(items.slice(0, SEL).map(i => i.id));
  const selOpts = {selected: items[0].id, selectedIds: fiveK};
  const selVisited = GPU.states(S, selOpts, tint);
  assert.ok(selVisited > 0 && selVisited < initVisited,
    `selecting 5k of 10k updates only changed slots (${selVisited} < ${initVisited})`);

  // Repeating the same 5k selection visits 0 slots (O(1) fast path).
  assert.equal(GPU.states(S, selOpts, tint), 0, "unchanged 5k selection visits 0 slots");

  // Clearing 5k selection visits only the 5k cleared items' slots, not the full board.
  const clearVisited = GPU.states(S, {selected: null, selectedIds: new Set()}, tint);
  assert.equal(clearVisited, selVisited, "clearing 5k selection visits only the deselected slots");

  // 2. overlayKey() stays O(1) and compact without joining 5,000 IDs.
  const k1 = GPU.overlayKey(selOpts);
  const k2 = GPU.overlayKey(selOpts);
  const k3 = GPU.overlayKey({selected: items[0].id, selectedIds: new Set(fiveK)});
  assert.equal(k1, k2, "overlayKey is stable for the same 5k Set");
  assert.notEqual(k1, k3, "overlayKey changes for a new 5k Set");
  assert.ok(k1.length < 256, `overlayKey must not join 5,000 IDs (got length ${k1.length})`);

  // 3. overlayWorld() batches all selection rectangles into one save/stroke/restore with viewport culling.
  const ctxCalls = I.ctxCalls;
  ctxCalls.save = ctxCalls.restore = ctxCalls.stroke = ctxCalls.rect = 0;
  GPU.overlayWorld(I, {scene: S, overlayWorld: null}, doc, defs, {...selOpts, layer: "Top"}, [10, 10, 4], {top: false, active: "Top", o2: {layer: "Top"}, viewport: [-10, -10, 50, 50]});
  assert.equal(ctxCalls.save, 1, "overlayWorld batches all selection boxes under 1 ctx.save()");
  assert.equal(ctxCalls.stroke, 1, "overlayWorld batches all selection boxes into 1 ctx.stroke()");
  assert.equal(ctxCalls.restore, 1, "overlayWorld balances 1 ctx.restore()");
  assert.equal(ctxCalls.rect, 100, "overlayWorld culls off-viewport vias (only 100 of 2,500 selected vias are in viewport)");

  // 4. Track edit handles skip per-segment draw splits past PCB.trackHandleLimit (64).
  assert.equal(WafflePCBAppearance.trackHandleLimit, 64);
  const trackDoc = {id: "b4", kind: "pcb", outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items: []};
  for (let i = 0; i < 120; i++) trackDoc.items.push({id: "tr" + i, kind: "track", layer: "Top", width: .2, points: [[1, i * .2], [10, i * .2]]});
  const TI = makeView(trackDoc, defs, docObj);
  // Warm GPU view.
  assert.equal(GPU.render(TI, trackDoc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false, origin: false}, false), true);
  // Select 10 tracks (<= 64): handles are drawn per track -> > 10 instanced draws.
  glCounters.drawInstanced = 0;
  assert.equal(GPU.render(TI, trackDoc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false, origin: false,
    selectedIds: new Set(trackDoc.items.slice(0, 10).map(i => i.id))}, false), true);
  const drawsSmall = glCounters.drawInstanced;
  assert.ok(drawsSmall >= 20, `<= 64 selected tracks still draw edit handles (${drawsSmall} instanced draws)`);
  // Select 120 tracks (> 64): no per-track split -> O(1) instanced draws.
  glCounters.drawInstanced = 0;
  assert.equal(GPU.render(TI, trackDoc, defs, {noReuse: true, reuseBase: false, layer: "Top", grid: false, origin: false,
    selectedIds: new Set(trackDoc.items.map(i => i.id))}, false), true);
  const drawsLarge = glCounters.drawInstanced;
  assert.ok(drawsLarge <= 5, `> 64 selected tracks skip per-segment handle splits (${drawsLarge} instanced draws)`);
  console.log("ok - props-5k states(), overlayKey(), overlayWorld() and track handles scale cleanly");
}

// ------------------------------------------------------------------ the union texture of translucent tracks
{
  const {GPU, docObj} = makeGPUContext(), was = WafflePCBAppearance.opacity.track;
  const doc = {id: "b5", kind: "pcb", outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items: [{id: "t1", kind: "track", layer: "Top", width: .2, points: [[1, 1], [10, 1]]}]};
  const I = makeView(doc, new Map(), docObj), frame = () => { assert.equal(GPU.render(I, doc, new Map(), {noReuse: true, reuseBase: false, layer: "Top", grid: false, origin: false}, false), true); return GPU.stats(I).gpuBytes; };
  try {
    const plain = frame(); WafflePCBAppearance.opacity.track = .5;
    assert.equal(frame() - plain, 400 * 300 * 4, "translucent tracks take a texture of the view's size"); for (let i = 0; i < 6; i++) frame();
    assert.equal(frame() - plain, 400 * 300 * 4, "it stays while they are drawn");
    WafflePCBAppearance.opacity.track = was; const after = Array.from({length: 4}, frame);
    assert.deepEqual(after.map(n => n - plain), [480000, 480000, 480000, 0], "four frames without it let it go");
  } finally { WafflePCBAppearance.opacity.track = was; }
  console.log("ok - the union texture goes once nothing is translucent");
}

// ------------------------------------------------------------------ (d) fitZoom pour LOD stability & settle/edit refinement
{
  // Build 4 dense curved pour regions (>= 1500 verts each so display LOD applies across levels 7, 6, 5, 4, -1).
  const makeCurvedPour = (cx, cy, layer, net, phase = 0) => {
    const outer = Array.from({length: 2000}, (_, i) => {
      const a = i * Math.PI / 1000, r = 20 + .25 * Math.sin(a * 11 + phase);
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    });
    const hole = [[cx - 5, cy - 5], [cx + 5, cy - 5], [cx + 5, cy + 5], [cx - 5, cy + 5]];
    return WafflePCBPours.region([outer, hole], layer, net);
  };
  const regions = [
    makeCurvedPour(40, 40, "Top", "GND"),
    makeCurvedPour(60, 40, "Top", "VCC"),
    makeCurvedPour(40, 60, "Bottom", "GND"),
    makeCurvedPour(60, 60, "Bottom", "VCC"),
  ];
  // Pre-build display LOD levels 7, 6, 5, 4 synchronously through WafflePourPaint's real idle queue.
  const idleJobs = [];
  const prevIdle = globalThis.WaffleIdle;
  globalThis.WaffleIdle = {idle(fn) { idleJobs.push(fn); return idleJobs.length; }, cancel() {}};
  try {
    for (const scale of [1.946, 2.857, 4.195, 9.041]) {
      for (const r of regions) WafflePourPaint.lodRingsAt(r, scale);
    }
    let guard = 0;
    while (idleJobs.length && guard++ < 500) {
      const fn = idleJobs.shift();
      fn({didTimeout: false, timeRemaining: () => 50});
    }
    assert.deepEqual(
      [1.946, 2.857, 4.195, 9.041, 20].map(s => WafflePourPaint.lodRingsAt(regions[0], s)?.level ?? -1),
      [7, 6, 5, 4, -1],
      "real display LOD levels 7, 6, 5, 4 and stored (-1) must be built"
    );

    const {GPU, docObj, timers} = makeGPUContext({pours: true});
    const doc = {
      id: "b5", kind: "pcb", outline: [[0, 0], [100, 0], [100, 100], [0, 100]],
      items: [{id: "v1", kind: "via", layer: "Multi", x: 50, y: 50, diameter: .8, drill: .4}],
      pcbDrawing: {pours: regions},
    };
    const defs = new Map();
    const I = makeView(doc, defs, docObj);
    I.pours = regions;
    const opts = {layer: "Top", layerMode: "all", grid: false, origin: false, showUnrouted: false, reuseBase: true, noReuse: false};

    // 1. Initial exact render at fit scale (1.946 -> level 7): uploads each pour once (4 total).
    I.setCam([50, 50, 1.946, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, {...opts, noReuse: true}, false), true);
    const st = GPU.views.get(I);
    assert.equal(GPU.stats(I).pourUploads, 4, "cold fit render uploads 4 pours once");
    assert.equal(st.pours.get(regions[0]).level, 7, "fit render uses display level 7");
    const initialPourBytes = GPU.stats(I).pourBytes;

    // 2. Simulate fitZoom: 8 cycles of zooming in across 4 LOD scales (7 -> 6 -> 5 -> 4) and back out (64 gesture frames).
    const cycle = [2.857, 4.195, 6.158, 9.041, 6.158, 4.195, 2.857, 1.946];
    for (let rep = 0; rep < 8; rep++) {
      for (const scale of cycle) {
        I.setCam([50, 50, scale, false, 400, 300, 1]);
        assert.equal(GPU.render(I, doc, defs, opts, true), true);
      }
    }
    const afterFitZoom = GPU.stats(I);
    assert.equal(afterFitZoom.pourUploads, 4, "oscillating zoom gestures must NOT re-upload unchanged pours (0 extra uploads across 64 frames)");
    assert.equal(afterFitZoom.pourCacheBytes, 0, "zoom gesture must not bloat pour alternate VRAM");
    assert.equal(afterFitZoom.pourBytes, initialPourBytes, "pour GPU memory stays flat during zoom gesture");

    // 3. Zooming in and settling at scale = 9.041 (level 4) restores exact LOD once the gesture settles.
    I.setCam([50, 50, 9.041, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, opts, true), true);
    assert.equal(GPU.stats(I).pourUploads, 4, "still 0 uploads while gesture is active at 9.041");
    assert.equal(st.pours.get(regions[0]).level, 7, "keeps level 7 during active gesture");
    // Exact settle render (gesture = false, as triggered after settleSlices finishes):
    st.idle = 0; st.settling = false;
    assert.equal(GPU.render(I, doc, defs, opts, false), true);
    assert.equal(st.pours.get(regions[0]).level, 4, "settled rest frame upgrades to exact level 4");
    assert.equal(GPU.stats(I).pourUploads, 8, "settling at level 4 uploads each pour once");

    // 4. Deep continuous zoom-in past gesture chordal error (> 4 px from level 4 -> scale > 125) upgrades mid-gesture
    //    to stored rings (-1), and subsequent zoom-in and zoom-out gestures perform 0 further uploads.
    I.setCam([50, 50, 140, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, opts, true), true);
    assert.equal(st.pours.get(regions[0]).level, -1, "deep continuous zoom-in upgrades to exact stored rings mid-gesture");
    assert.equal(GPU.stats(I).pourUploads, 12, "deep zoom-in uploads stored rings once");
    for (const scale of [250, 140, 40, 10, 4, 1.946]) {
      I.setCam([50, 50, scale, false, 400, 300, 1]);
      assert.equal(GPU.render(I, doc, defs, opts, true), true);
    }
    assert.equal(GPU.stats(I).pourUploads, 12, "zooming further in or back out from stored rings incurs 0 uploads");

    // 5. Editing/repouring a pour invalidates immediately even during an active gesture.
    const beforeEdit = GPU.stats(I).pourUploads;
    Object.assign(regions[0], makeCurvedPour(40, 40, "Top", "GND", 1.5));
    I.cache.rev++;
    I.setCam([50, 50, 9.041, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, opts, true), true);
    assert.equal(GPU.stats(I).pourUploads, beforeEdit + 1, "edited pour re-uploads immediately even during a gesture");

    // 6. Full-path zoom gesture on a board with no airwires still defers pour LOD and schedules settle.
    I.setCam([50, 50, 1.946, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, {...opts, noReuse: true}, false), true);
    // Force full path on gesture by clearing st.exact (simulating overlayWorld not covering a wide zoom-out).
    st.exact = null;
    timers.clear();
    const beforeFull = GPU.stats(I).pourUploads;
    I.setCam([50, 50, 9.041, false, 400, 300, 1]);
    assert.equal(GPU.render(I, doc, defs, opts, true), true);
    assert.equal(GPU.stats(I).pourUploads, beforeFull, "full-path zoom gesture also defers pour LOD re-upload");
    assert.equal(st.exact.pourPreview, true, "full-path deferred pour marks exact.pourPreview");
    assert.equal(GPU.resourceCounters(I).exactCamera, false, "exactCamera stays false while pour LOD is deferred");
    assert.ok(timers.size > 0, "full-path deferred pour arms the idle settle timer");
    // Fire settle timer -> settling frame -> finishes preview at exact level 4.
    for (const {fn} of [...timers.values()]) fn();
    assert.equal(GPU.render(I, doc, defs, opts, false), true);
    assert.equal(st.exact.pourPreview, false, "settle clears pourPreview");
    assert.equal(st.pours.get(regions[1]).level, 4, "settle upgrades full-path deferred pour to exact level 4");

    console.log("ok - fitZoom gesture defers pour LOD churn, upgrades deep zoom/edits, and settles exact");
  } finally {
    globalThis.WaffleIdle = prevIdle;
    WafflePCBPours.release(regions, []);
  }
}

// ------------------------------------------------------------------ (e) ringSides & fanOf parity
{
  const {GPU, gl} = makeGPUContext();
  // Independent unindexed reference implementation of even-odd ring side classification.
  function refRingSides(rings) {
    const sides = new Int8Array(rings.length);
    let y0 = Infinity, y1 = -Infinity, total = 0;
    const ok = rings.map(r => {
      const n = r.length;
      if (n < 6) return false;
      for (let j = 0; j < n; j++) if (!Number.isFinite(r[j])) return false;
      for (let j = 1; j < n; j += 2) { if (r[j] < y0) y0 = r[j]; if (r[j] > y1) y1 = r[j]; }
      total += n >> 1;
      return true;
    });
    if (!total || !(y1 > y0)) return sides;
    const inside = (x, y) => {
      if (!(y >= y0 && y <= y1)) return false;
      let odd = false;
      for (let i = 0; i < rings.length; i++) {
        if (!ok[i]) continue;
        const r = rings[i], n = r.length;
        for (let j = 0; j < n; j += 2) {
          const k = (j + 2) % n, ax = r[j], ay = r[j + 1], bx = r[k], by = r[k + 1];
          if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) odd = !odd;
        }
      }
      return odd;
    };
    for (let i = 0; i < rings.length; i++) {
      if (!ok[i]) continue;
      const r = rings[i], n = r.length;
      let best = 0, bj = -1;
      for (let j = 0; j < n; j += 2) {
        const k = (j + 2) % n, d = (r[k] - r[j]) ** 2 + (r[k + 1] - r[j + 1]) ** 2;
        if (d > best) { best = d; bj = j; }
      }
      if (bj < 0) continue;
      const k = (bj + 2) % n, e = 1e-4 / Math.sqrt(best);
      const dx = r[k] - r[bj], dy = r[k + 1] - r[bj + 1], mx = (r[bj] + r[k]) / 2, my = (r[bj + 1] + r[k + 1]) / 2;
      const left = inside(mx - dy * e, my + dx * e), right = inside(mx + dy * e, my - dx * e);
      sides[i] = left === right ? 0 : left ? 1 : -1;
    }
    return sides;
  }
  const circle = (cx, cy, r, n, ccw = true) => {
    const out = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
      const a = (ccw ? 1 : -1) * i * 2 * Math.PI / n;
      out[i * 2] = cx + Math.cos(a) * r; out[i * 2 + 1] = cy + Math.sin(a) * r;
    }
    return out;
  };
  const rect = (x, y, w, h, ccw = true) => ccw
    ? new Float64Array([x, y, x + w, y, x + w, y + h, x, y + h])
    : new Float64Array([x, y, x, y + h, x + w, y + h, x + w, y]);

  // 1. Single ring (CW and CCW).
  for (const r of [[rect(0, 0, 10, 10, true)], [rect(0, 0, 10, 10, false)], [circle(5, 5, 4, 200, true)]]) {
    assert.deepEqual(Array.from(GPU.ringSides(r)), Array.from(refRingSides(r)), "single ring parity");
  }

  // 2. Large outer boundary (320 verts -> triggers testRingBanded) + 400 holes + 40 islands + 10 inner holes + degenerate/NaN.
  const nested = [circle(50, 50, 48, 320, true)];
  for (let row = 0; row < 20; row++) {
    for (let col = 0; col < 20; col++) {
      const cx = 20 + col * 3, cy = 20 + row * 3;
      nested.push(circle(cx, cy, 0.9, 16, (row + col) % 2 === 0));
      if (row < 4 && col < 10) {
        nested.push(circle(cx, cy, 0.5, 12, (row + col) % 2 === 1));
        if (row === 0) nested.push(rect(cx - 0.15, cy - 0.15, 0.3, 0.3, col % 2 === 0));
      }
    }
  }
  // Disjoint island, coincident duplicate edge ring, bowtie self-intersection, collinear zero-area, and non-finite.
  nested.push(rect(120, 10, 20, 20, false));
  nested.push(rect(122, 12, 5, 5, true));
  nested.push(new Float64Array([122, 12, 127, 12, 127, 17, 122, 17])); // exact duplicate of previous hole
  nested.push(new Float64Array([130, 12, 136, 18, 136, 12, 130, 18])); // self-intersecting bowtie
  nested.push(new Float64Array([1, 1, 2, 2, 3, 3])); // zero-area collinear
  nested.push(new Float64Array([0, 0, NaN, 1, 2, 2])); // non-finite
  nested.push(new Float64Array([0, 0, Infinity, 1, 2, 2])); // non-finite
  assert.deepEqual(Array.from(GPU.ringSides(nested)), Array.from(refRingSides(nested)),
    "nested 450-ring topology with islands, duplicates, bowtie, collinear, and NaN matches reference exactly");

  // Touching equal-edge squares: verifies longest-edge tie-breaking matches reference edge order (0->2 before (n-2)->0).
  const touching = [
    new Float64Array([0, 0, 10, 0, 10, 10, 0, 10]),
    new Float64Array([0, 0, 0, 10, -10, 10, -10, 0]),
    new Float64Array([10, 0, 20, 0, 20, 10, 10, 10]),
  ];
  assert.deepEqual(Array.from(GPU.ringSides(touching)), Array.from(refRingSides(touching)),
    "touching equal-edge squares match reference tie-breaking exactly");

  // 3. Verify fanOf with edges=true builds valid buffers with exact cover & edge counts.
  const mesh = GPU.fanOf(gl, nested.slice(0, 10), true);
  const expectedVerts = nested.slice(0, 10).reduce((s, r) => s + (r.length >> 1) + 1, 0);
  const expectedTris = nested.slice(0, 10).reduce((s, r) => s + Math.max(0, (r.length >> 1) - 2), 0);
  assert.equal(mesh.cover, expectedVerts);
  assert.equal(mesh.edges, expectedVerts - 1);
  assert.equal(mesh.count, expectedTris * 3);
  console.log("ok - ringSides and fanOf match reference exactly across single, nested, and degenerate topologies");
}

// ------------------------------------------------------------------ (f) writeGlyphSDF bit-for-bit parity
{
  const {GPU} = makeGPUContext();
  const C = GPU.CAPTION, W = C.w * C.sample, H = C.h * C.sample;
  function refDistanceSquared(f, w, h) {
    const n = Math.max(w, h), line = new Float64Array(n), at = new Int32Array(n), cut = new Float64Array(n + 1);
    for (let pass = 0; pass < 2; pass++) {
      const count = pass ? h : w, len = pass ? w : h, step = pass ? 1 : w;
      for (let j = 0; j < count; j++) {
        const first = pass ? j * w : j;
        for (let q = 0; q < len; q++) line[q] = f[first + q * step];
        let k = 0; at[0] = 0; cut[0] = -1e20; cut[1] = 1e20;
        for (let q = 1; q < len; q++) {
          let v = at[k], s = ((line[q] + q * q) - (line[v] + v * v)) / (2 * q - 2 * v);
          while (s <= cut[k]) { v = at[--k]; s = ((line[q] + q * q) - (line[v] + v * v)) / (2 * q - 2 * v); }
          at[++k] = q; cut[k] = s; cut[k + 1] = 1e20;
        }
        k = 0;
        for (let q = 0; q < len; q++) { while (cut[k + 1] < q) k++; const v = at[k]; f[first + q * step] = (q - v) * (q - v) + line[v]; }
      }
    }
  }
  function refSDF(pixels) {
    const toInk = new Float64Array(W * H), toGap = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) { const ink = pixels[4 * i + 3] >= 128; toInk[i] = ink ? 0 : 1e20; toGap[i] = ink ? 1e20 : 0; }
    refDistanceSquared(toInk, W, H); refDistanceSquared(toGap, W, H);
    const out = new Uint8Array(C.w * C.h), mid = (C.sample - 1) >> 1;
    for (let y = 0; y < C.h; y++) for (let x = 0; x < C.w; x++) {
      const i = (y * C.sample + mid) * W + x * C.sample + mid;
      const d = (Math.sqrt(toInk[i]) - Math.sqrt(toGap[i])) / C.sample;
      out[y * C.w + x] = Math.max(0, Math.min(255, Math.round((.5 - d / (2 * C.spread)) * 255)));
    }
    return out;
  }
  const patterns = {
    empty: new Uint8ClampedArray(W * H * 4),
    solid: (() => { const a = new Uint8ClampedArray(W * H * 4); for (let i = 3; i < a.length; i += 4) a[i] = 255; return a; })(),
    dot: (() => { const a = new Uint8ClampedArray(W * H * 4); a[(120 * W + 96) * 4 + 3] = 255; return a; })(),
    boxAndDiag: (() => {
      const a = new Uint8ClampedArray(W * H * 4);
      for (let y = 40; y < 200; y++) for (let x = 40; x < 152; x++) {
        if (x < 52 || x >= 140 || y < 52 || y >= 188 || Math.abs((x - 40) - (y - 40)) < 6) a[(y * W + x) * 4 + 3] = 255;
      }
      return a;
    })(),
    noisy: (() => {
      const a = new Uint8ClampedArray(W * H * 4);
      let s = 1234567;
      for (let i = 0; i < W * H; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; if ((s >>> 28) === 0) a[i * 4 + 3] = 255; }
      return a;
    })(),
  };
  for (const [name, pixels] of Object.entries(patterns)) {
    const actual = new Uint8Array(C.w * C.h);
    GPU.writeGlyphSDF(pixels, C, actual, C.w, 0, 0);
    const expected = refSDF(pixels);
    let diffs = 0;
    for (let i = 0; i < actual.length; i++) if (actual[i] !== expected[i]) diffs++;
    assert.equal(diffs, 0, `writeGlyphSDF(${name}) must match 2D reference bit-for-bit`);
  }
  console.log("ok - writeGlyphSDF matches full 2D reference bit-for-bit across all glyph patterns");
}

// ------------------------------------------------------------------ (g) build / emit / replace / undo parity
{
  const {GPU, docObj} = makeGPUContext();
  const fp = {
    shapes: [
      {kind: "circle", x: 0, y: 0, r: .5, layer: "Silk", fill: true, width: .1},
      {kind: "line", points: [[-1, -1], [1, -1], [1, 1], [-1, 1]], closed: true, fill: true, style: "package", layer: "Silk", width: .12},
    ],
    pads: [
      {number: "1", x: -0.8, y: 0, w: .6, h: .8, shape: "roundrect", layer: "Top", angle: 0},
      {number: "2", x: 0.8, y: 0, w: .6, h: .8, shape: "rect", layer: "Top", angle: 90, drill: .3, slotLength: .5, slotAngle: 30},
    ],
  };
  const defs = new Map([["R1", {id: "R1", footprint: fp}]]);
  const items = [
    {id: "p1", kind: "part", def: "R1", x: 10, y: 10, angle: 45, mirror: false, pinNets: {"1": "GND", "2": "VCC"}},
    {id: "p2", kind: "part", def: "R1", x: 20, y: 10, angle: 90, mirror: true, pinNets: {"1": "VCC", "2": "SIG"}},
    {id: "t1", kind: "track", layer: "Top", width: .25, net: "GND", points: [[0, 0], [5, 0], [10, 5]]},
    {id: "v1", kind: "via", layer: "Multi", x: 15, y: 15, diameter: .8, drill: .4, net: "GND"},
    {id: "pad1", kind: "pad", layer: "Top", x: 25, y: 15, w: 1.2, h: .8, angle: 30, shape: "octagon", net: "SIG"},
    {id: "poly1", kind: "polygon", layer: "Bottom", fill: true, closed: true, width: .2, net: "GND", points: [[1, 1], [4, 1], [4, 4], [1, 4]]},
  ];
  const doc = {id: "b6", kind: "pcb", outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items};
  const makeCache = rev => ({
    doc, defs, rev, all: items.slice(),
    byId: new Map(items.map(i => [i.id, i])),
    boxes: new Map(items.map(i => [i, [0, 0, 30, 30]])),
    bounds: [0, 0, 50, 40],
  });
  const st = {gl: {}, stats: {builds: 0, buildMs: 0, updates: 0, updateMs: 0, updated: 0}, parked: new Map()};
  const stFresh = {gl: {}, stats: {builds: 0, buildMs: 0, updates: 0, updateMs: 0, updated: 0}, parked: new Map()};
  const compareScenes = (label, a, b) => {
    const names = ["tri", "seg", "blob", "viaMarks", "ptri", "pseg", "pblob", "xtri", "xseg", "cap", "kfill", "kband", "kdash"];
    assert.deepEqual([...a.layers.keys()].sort(), [...b.layers.keys()].sort(), label + ": same layers");
    for (const [layer, la] of a.layers) {
      const lb = b.layers.get(layer);
      for (const prop of names) {
        const ba = la[prop], bb = lb[prop];
        const liveA = [], liveB = [];
        for (let s = 0; s < ba.n; s++) if (ba.own[s]) liveA.push([ba.own[s].id, Array.from(ba.f.subarray(s * ba.stride, (s + 1) * ba.stride))]);
        for (let s = 0; s < bb.n; s++) if (bb.own[s]) liveB.push([bb.own[s].id, Array.from(bb.f.subarray(s * bb.stride, (s + 1) * bb.stride))]);
        assert.deepEqual(liveA, liveB, `${label}: ${layer}.${prop} matches fresh rebuild`);
      }
    }
  };
  let c = makeCache(1);
  GPU.update(st, c, "Top");
  compareScenes("initial build", st.scene, GPU.build(stFresh, c, "Top", false, null));

  // Move part (incremental replace in place) + mirror part + append track + remove track + undo back.
  items[0].x += 2.5;
  let c2 = makeCache(2); c2.delta = {from: 1, to: 2, changed: [items[0]], removed: [], appendOnly: true, known: true};
  GPU.update(st, c2, "Top");
  compareScenes("incremental part move", st.scene, GPU.build(stFresh, c2, "Top", false, null));

  items[0].mirror = true;
  let c3 = makeCache(3); c3.delta = {from: 2, to: 3, changed: [items[0]], removed: [], appendOnly: true, known: true};
  GPU.update(st, c3, "Top");
  compareScenes("incremental part mirror", st.scene, GPU.build(stFresh, c3, "Top", false, null));

  const added = {id: "t2", kind: "track", layer: "Top", width: .3, net: "SIG", points: [[2, 2], [8, 8]]};
  items.unshift(added);
  let c4 = makeCache(4); c4.delta = {from: 3, to: 4, changed: [added], removed: [], appendOnly: false, known: true};
  GPU.update(st, c4, "Top");
  compareScenes("insert before + reorder", st.scene, GPU.build(stFresh, c4, "Top", false, null));

  items.shift();
  let c5 = makeCache(5); c5.delta = {from: 4, to: 5, changed: [], removed: [{id: added.id, item: added}], appendOnly: false, known: true};
  GPU.update(st, c5, "Top");
  compareScenes("remove (undo)", st.scene, GPU.build(stFresh, c5, "Top", false, null));

  // Toggle active layer & netNames.
  GPU.update(st, c5, "Bottom", false, false);
  compareScenes("active layer + netNames toggle", st.scene, GPU.build(stFresh, c5, "Bottom", false, null));
  console.log("ok - incremental emit/replace/reorder/undo matches fresh build across all object kinds");
}

// ------------------------------------------------------------------ (h) incremental airwires() in-place diffing
{
  const {GPU} = makeGPUContext();
  const doc = {id: "b7", kind: "pcb", outline: [[0, 0], [100, 0], [100, 100], [0, 100]], items: []};
  const cache = {doc, defs: new Map(), rev: 1, all: [], byId: new Map(), boxes: new Map(), bounds: [0, 0, 100, 100]};
  const st = {gl: {}, stats: {builds: 0, buildMs: 0, updates: 0}, parked: new Map()};
  const S = GPU.build(st, cache, "Top", false, null);
  const SFresh = GPU.build({gl: {}, stats: {builds: 0, buildMs: 0, updates: 0}, parked: new Map()}, cache, "Top", false, null);

  const wires = Array.from({length: 2000}, (_, i) => ({from: [i * .04, (i % 50) * 1.3], to: [i * .04 + 1.2, (i % 50) * 1.3 + .6], net: "N" + (i % 16)}));
  const plainTint = {key: "", byNet: null};
  const compareAir = (label, a, b) => {
    assert.equal(a.n, b.n, label + ": wire count");
    for (let s = 0; s < a.n; s++) {
      assert.equal(a.net[s], b.net[s], label + ": net slot " + s);
      for (let j = 0; j < 8; j++) assert.equal(a.f[s * 8 + j], b.f[s * 8 + j], label + ": float " + j + " slot " + s);
    }
  };

  GPU.airwires(S, {airwires: wires}, plainTint);
  GPU.states(S, {selected: null, selectedIds: new Set()}, plainTint);
  S.air.lo = Infinity; S.air.hi = -1; S.air.slo = 0; S.air.shi = -1;

  // Move 2 wires in place: only 2 slots dirtied and 2 state slots visited.
  const moved = wires.slice();
  moved[400] = {from: [12.3, 4.5], to: [13.4, 5.6], net: "N0"};
  moved[401] = {from: [12.3, 4.5], to: [11.2, 3.4], net: "N1"};
  GPU.airwires(S, {airwires: moved}, plainTint);
  assert.equal(S.air.lo, 400, "only changed wire range start is dirtied");
  assert.equal(S.air.hi, 401, "only changed wire range end is dirtied");
  assert.equal(S.fresh.reduce((n, r) => n + r[2], 0), 2, "only 2 changed slots queued for state refresh");
  const visited = GPU.states(S, {selected: null, selectedIds: new Set()}, plainTint);
  assert.equal(visited, 2, "states() visits only the 2 moved airwire slots");

  GPU.airwires(SFresh, {airwires: moved}, plainTint);
  compareAir("in-place 2-wire move", S.air, SFresh.air);

  // Grow by 5 wires, then shrink by 10 wires, then switch to net-colour tinting.
  const grown = moved.concat(Array.from({length: 5}, (_, j) => ({from: [1, j], to: [2, j + 1], net: "N" + j})));
  S.air.lo = Infinity; S.air.hi = -1;
  GPU.airwires(S, {airwires: grown}, plainTint);
  assert.equal(S.air.lo, 2000, "appended airwires dirty only appended tail");
  assert.equal(S.air.hi, 2004);
  SFresh.airRes = null; GPU.airwires(SFresh, {airwires: grown}, plainTint);
  compareAir("grown airwires", S.air, SFresh.air);

  const shrunk = grown.slice(0, 1995);
  GPU.airwires(S, {airwires: shrunk}, plainTint);
  assert.equal(S.air.n, 1995);
  for (let s = 1995; s < 2005; s++) assert.equal(S.air.own[s], null, "shrunk tail clears own[]");

  const colorTint = {key: "N0=#ff0000;N1=#00ff00", byNet: new Map([["N0", 1], ["N1", 2]])};
  GPU.airwires(S, {airwires: shrunk}, colorTint);
  SFresh.airRes = null; GPU.airwires(SFresh, {airwires: shrunk}, colorTint);
  compareAir("tinted airwire groups", S.air, SFresh.air);
  assert.deepEqual(S.airGroups, SFresh.airGroups, "tinted airwire group ranges match fresh build");

  // Grow past glCap without uploading, then shrink below glCap (both with and without low-slot edits):
  // dirty range b.hi/b.shi must clamp to b.n - 1 so upload() never emits an out-of-bounds bufferSubData.
  {
    const {GPU: G2, gl: gl2} = makeGPUContext();
    let boundBuf = null;
    const bufSizes = new Map();
    const subWrites = [];
    gl2.createBuffer = () => { const b = {}; bufSizes.set(b, 0); return b; };
    gl2.bindBuffer = (_t, b) => { boundBuf = b; };
    gl2.bufferData = (_t, view) => { bufSizes.set(boundBuf, typeof view === "number" ? view : view.byteLength); };
    gl2.bufferSubData = (_t, offset, view, first = 0, count = view.length - first) => {
      const byteLen = count * view.BYTES_PER_ELEMENT;
      const cap = bufSizes.get(boundBuf) || 0;
      assert.ok(offset >= 0 && byteLen > 0 && offset + byteLen <= cap,
        `bufferSubData out of bounds: offset=${offset} len=${byteLen} end=${offset + byteLen} cap=${cap}`);
      subWrites.push({buf: boundBuf, offset, byteLen});
    };
    const S2 = G2.build({gl: gl2, stats: {builds: 0, buildMs: 0, updates: 0}, parked: new Map()}, cache, "Top", false, null);
    const st2 = {gl: gl2, checkMemory: false};
    const mk = n => Array.from({length: n}, (_, i) => ({from: [i, 0], to: [i + 1, 1], net: "N" + (i % 8)}));

    // Initial upload of 100 wires -> glCap = 128 (4096 bytes for floats, 512 bytes for states).
    G2.airwires(S2, {airwires: mk(100)}, plainTint);
    G2.upload(st2, S2.air);
    assert.equal(S2.air.glCap, 128);

    // Grow to 200 wires WITHOUT uploading (simulating moving frame with offscreen tinted airwires),
    // then shrink to 50 wires with wire 5 modified and upload.
    G2.airwires(S2, {airwires: mk(200)}, plainTint);
    const fifty = mk(50);
    fifty[5] = {from: [99, 99], to: [100, 100], net: "N7"};
    G2.airwires(S2, {airwires: fifty}, plainTint);
    assert.equal(S2.air.n, 50);
    assert.ok(S2.air.hi < 50, "airwires() clamps b.hi below shrunk b.n");
    assert.ok(S2.air.shi < 50, "airwires() clamps b.shi below shrunk b.n");
    subWrites.length = 0;
    G2.upload(st2, S2.air);
    assert.ok(subWrites.length >= 1, "valid modified slot in shrunk buffer still uploads");

    // Also test grow past glCap with an unchanged prefix then shrink back to 50 -> 0 uploads.
    G2.airwires(S2, {airwires: fifty.concat(mk(150))}, plainTint);
    G2.airwires(S2, {airwires: fifty}, plainTint);
    assert.equal(S2.air.hi, -1, "shrinking back to unchanged prefix resets empty dirty range");
    assert.equal(S2.air.lo, Infinity);
    subWrites.length = 0;
    G2.upload(st2, S2.air);
    assert.equal(subWrites.length, 0, "no bufferSubData needed when shrunk prefix is unchanged");

    // Defense-in-depth in upload(): even if a caller manually shrinks b.n after marking b.hi >= b.glCap, upload() clamps.
    S2.air.lo = 10; S2.air.hi = 180; S2.air.n = 40;
    subWrites.length = 0;
    G2.upload(st2, S2.air);
    assert.equal(subWrites.length, 1);
    assert.equal(subWrites[0].offset, 10 * 32);
    assert.equal(subWrites[0].byteLen, (39 - 10 + 1) * 32);
  }
  console.log("ok - incremental airwires() diffs in place and matches fresh build across move/grow/shrink/tint");
}
