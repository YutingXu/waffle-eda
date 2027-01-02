"use strict";
// Unit & lifecycle tests for WaffleCanvasGPUSchematic (Option A — Pure Engineering Paper).
// Covers eligibility, retained vector caching, incremental damage invalidation, 2× zoom tiers &
// deferred gesture upgrades, LRU VRAM cap eviction, evictDocuments, webglcontextlost/restored,
// hidden zero-GPU-draw invariant, Option A infinite-sheet overview cluster LOD vs finite sheets,
// and composite() + WaffleAgentSnip integration.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh canvas-gpu-schematic).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

require("../../app/kernel/model/model.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/schematic-authoring/sch-appearance.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/schematic-authoring/sch-clusters.js");

const gpuSchSrc = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-schematic.js"), "utf8");

function makeMock2DCtx(log) {
  const ctx = {
    fillStyle: "#000", strokeStyle: "#000", lineWidth: 1, globalAlpha: 1, font: "", textAlign: "left",
    textBaseline: "alphabetic", lineCap: "round", lineJoin: "round",
    save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, scale() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, rect() {}, arc() {}, clip() {},
    fill() {}, stroke() {}, setLineDash() {},
    clearRect(x, y, w, h) { log.clears.push([x, y, w, h]); },
    fillRect(x, y, w, h) { log.fillRects.push([x, y, w, h, this.fillStyle]); },
    strokeRect(x, y, w, h) { log.strokeRects.push([x, y, w, h, this.strokeStyle]); },
    fillText(text, x, y) { log.texts.push({text, x, y, alpha: this.globalAlpha, font: this.font}); },
    measureText(s) { return {width: String(s || "").length * 6, fontBoundingBoxAscent: 80, fontBoundingBoxDescent: 20, alphabeticBaseline: 0, actualBoundingBoxAscent: 70}; },
    drawImage(src, ...args) { log.drawImages.push({src, args}); }
  };
  return ctx;
}

function makeMockGL(glLog) {
  let lost = false, nextId = 1;
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, ACTIVE_UNIFORMS: 5,
    ARRAY_BUFFER: 6, DYNAMIC_DRAW: 7, FLOAT: 8, TRIANGLES: 9, TRIANGLE_STRIP: 10,
    TEXTURE_2D: 11, TEXTURE0: 12, RGBA: 13, UNSIGNED_BYTE: 14, LINEAR: 15, CLAMP_TO_EDGE: 16,
    TEXTURE_MIN_FILTER: 17, TEXTURE_MAG_FILTER: 18, TEXTURE_WRAP_S: 19, TEXTURE_WRAP_T: 20,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 21, FRAMEBUFFER: 22, SCISSOR_TEST: 23, DEPTH_TEST: 24,
    CULL_FACE: 25, BLEND: 26, ONE: 27, ONE_MINUS_SRC_ALPHA: 28,
    MAX_VIEWPORT_DIMS: 29, MAX_TEXTURE_SIZE: 30,
    drawingBufferWidth: 800, drawingBufferHeight: 600,
    isContextLost: () => lost,
    getParameter(p) { return p === 29 ? [4096, 4096] : p === 30 ? 2048 : 0; },
    createShader() { return {id: nextId++}; }, shaderSource() {}, compileShader() {},
    getShaderParameter() { return true; }, getShaderInfoLog() { return ""; }, deleteShader() {},
    createProgram() { return {id: nextId++}; }, attachShader() {}, linkProgram() {},
    getProgramParameter(p, k) { return k === 5 ? 12 : true; }, getProgramInfoLog() { return ""; },
    getActiveUniform(p, i) {
      const names = ["u_cam", "u_res", "u_rect", "u_gridCfg", "u_ws", "u_paper", "u_grid", "u_infinite", "u_dotPx", "u_sel", "u_tex", "u_alpha"];
      return {name: names[i] || ("u_" + i)};
    },
    getUniformLocation(p, name) { return name; }, deleteProgram() { glLog.deletedPrograms++; },
    useProgram() {}, uniform1f() {}, uniform1i() {}, uniform2f() {}, uniform3f() {}, uniform4f() {},
    createVertexArray() { return {id: nextId++}; }, bindVertexArray() {}, deleteVertexArray() { glLog.deletedVaos++; },
    createBuffer() { return {id: nextId++}; }, bindBuffer() {}, deleteBuffer() { glLog.deletedBuffers++; },
    bufferData(t, d) { glLog.bufferData++; glLog.uploadBytes += d?.byteLength || 0; },
    bufferSubData(t, o, d, first, count) { glLog.bufferSubData++; glLog.uploadBytes += (count || 0) * 4; },
    enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture() { const t = {id: nextId++}; glLog.liveTex.add(t); return t; },
    bindTexture() {}, pixelStorei() {}, texParameteri() {}, activeTexture() {},
    texImage2D() { glLog.texUploads++; },
    deleteTexture(t) { glLog.deletedTex++; glLog.liveTex.delete(t); },
    bindFramebuffer() {}, viewport() {}, disable() {}, enable() {}, blendFunc() {},
    drawArrays() { glLog.draws++; },
    drawArraysInstanced() { glLog.draws++; },
    readPixels() { glLog.readPixels++; },
    getExtension(name) {
      if (name === "WEBGL_lose_context") return {
        loseContext() { lost = true; gl._canvas?.emit("webglcontextlost", {preventDefault() {}}); },
        restoreContext() { lost = false; gl._canvas?.emit("webglcontextrestored", {}); }
      };
      return null;
    }
  };
  return gl;
}

function makeMockCanvas(w, h, glLog, ctxLog) {
  const listeners = new Map();
  let curGl = null;
  const el = {
    width: w, height: h, clientWidth: w, clientHeight: h, offsetLeft: 0, offsetTop: 0,
    isConnected: true, style: {position: "", display: ""}, className: "", parentNode: null,
    get ownerDocument() { return globalThis.document; },
    setAttribute() {},
    addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    removeEventListener(ev, fn) { const a = listeners.get(ev); if (!a) return; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    emit(ev, arg) { for (const fn of [...(listeners.get(ev) || [])]) fn(arg); },
    remove() { this.isConnected = false; this.parentNode = null; },
    replaceWith(next) { next.parentNode = this.parentNode; this.parentNode = null; this.isConnected = false; },
    toDataURL() { return "data:image/png;base64,MOCK"; },
    getContext(kind) {
      if (kind === "webgl2") {
        curGl = makeMockGL(glLog);
        curGl._canvas = el;
        Object.defineProperty(curGl, "drawingBufferWidth", {get: () => el.width});
        Object.defineProperty(curGl, "drawingBufferHeight", {get: () => el.height});
        glLog.contexts.push(curGl);
        return curGl;
      }
      return makeMock2DCtx(ctxLog);
    }
  };
  return el;
}

function createHarness() {
  const glLog = {draws: 0, texUploads: 0, deletedTex: 0, liveTex: new Set(), bufferData: 0, bufferSubData: 0, uploadBytes: 0, deletedBuffers: 0, deletedVaos: 0, deletedPrograms: 0, readPixels: 0, contexts: []};
  const ctxLog = {clears: [], fillRects: [], strokeRects: [], texts: [], drawImages: []};
  let visible = true, prefMode = "auto", prefUse = true, repaints = 0, surfacesLost = 0, powerCb = null;
  const registered = [], children = [];
  const parent = {
    children,
    insertBefore(node, ref) { children.push(node); node.parentNode = parent; node.isConnected = true; },
    querySelectorAll(sel) { return sel.includes("atrium-gpu-board") ? children.filter(c => String(c.className).includes("atrium-gpu-board")) : []; }
  };
  const mainCanvas = makeMockCanvas(800, 600, glLog, ctxLog);
  mainCanvas.parentNode = parent; mainCanvas.parentElement = parent;
  const mainCtx = mainCanvas.getContext("2d");

  globalThis.WebGL2RenderingContext = function () {};
  globalThis.OffscreenCanvas = undefined;
  globalThis.WafflePower = {visible: () => visible, onChange: cb => { powerCb = cb; }};
  globalThis.WaffleIdle = {idle: fn => { fn({didTimeout: false}); return 1; }, cancel() {}};
  globalThis.WaffleNavHost = {redraw() { repaints++; }, units: () => "mm", panes: () => null};
  globalThis.WaffleCanvasGPUPref = {
    decision: () => ({mode: prefMode, use: prefMode !== "2d" && prefUse, powerPreference: "low-power", reason: prefMode === "2d" ? "set to 2D" : "", device: "MockGPU"})
  };
  globalThis.WaffleCanvas = {
    resizeBacking(c, w, h) { c.width = w; c.height = h; },
    partBox(p) { return [p.x - 4, p.y - 3, p.x + 4, p.y + 3]; },
    registerRenderer(r) { registered.push(r); }
  };
  globalThis.document = {
    scripts: [1, 2, 3], fonts: {status: "loaded"},
    createElement(tag) {
      assert.equal(tag, "canvas");
      return makeMockCanvas(1, 1, glLog, ctxLog);
    }
  };
  delete globalThis.__waffleSchGpuCapMB;
  delete globalThis.__waffleSchGpuTexCapMB;
  new Function(gpuSchSrc)();
  const GPU = globalThis.WaffleCanvasGPUSchematic;
  assert.equal(registered.length, 1, "registers itself with WaffleCanvas.registerRenderer");
  assert.equal(registered[0], GPU);

  const def = {
    id: "ic", name: "IC",
    symbol: {
      pins: [{number: "1", name: "IN", x: -4, y: 0}, {number: "2", name: "OUT", x: 4, y: 0}],
      shapes: [
        {kind: "path", fill: true, closed: true, points: [[-4, -3], [4, -3], [4, 3], [-4, 3]]},
        {kind: "path", style: "pin", points: [[-6, 0], [-4, 0]]},
        {kind: "path", style: "pin", points: [[4, 0], [6, 0]]}
      ]
    },
    schDrawing: {pins: [{name: "IN", number: "1", start: [-4, 0], end: [-6, 0], direction: [-1, 0]}, {name: "OUT", number: "2", start: [4, 0], end: [6, 0], direction: [1, 0]}]}
  };
  const defs = new Map([[def.id, def]]);

  function makeView(doc) {
    let cx = 50, cy = 40, scale = 4, dpr = 1;
    let rev = 1;
    const boxes = new Map(), byId = new Map();
    const rebuildBoxes = d => {
      boxes.clear(); byId.clear();
      for (const it of d.items) {
        byId.set(it.id, it);
        if (it.kind === "wire") boxes.set(it, Waffle.bounds(it.points));
        else if (it.kind === "part") boxes.set(it, [it.x - 8, it.y - 6, it.x + 8, it.y + 6]);
        else if (it.kind === "textframe" || it.kind === "sheetsymbol" || it.kind === "image") boxes.set(it, [it.x, it.y, it.x + (it.w || 20), it.y + (it.h || 10)]);
        else boxes.set(it, [(it.x || 0) - 2, (it.y || 0) - 2, (it.x || 0) + 2, (it.y || 0) + 2]);
      }
    };
    rebuildBoxes(doc);
    const cache = {doc, rev, all: doc.items, boxes, byId, project: null, bounds: [0, 0, 200, 120]};
    const schHost = {
      sch: WaffleSchAppearance,
      drawingOrder: i => i.kind === "textframe" || i.kind === "sheetsymbol" || i.kind === "image" ? 0 : i.kind === "wire" ? 1 : i.kind === "part" ? 3 : 4,
      visible: (i, hidden) => !hidden?.has(i.layer || ""),
      chosen: (i, opts) => i.id === opts.selected || !!opts.selectedIds?.has(i.id),
      resolvePart: (i, d, df) => ({item: i, def: df.get(i.def)}),
      partGeom: df => df?.symbol,
      referencePositions: p => ({ref: [p.x, p.y - 4], value: [p.x, p.y + 5], align: "center"}),
      schematicStrokeWidth: i => i.width || 0.254,
      wireBand: 0.9,
      worldViewport: () => [cx - 400 / scale, cy - 300 / scale, cx + 400 / scale, cy + 300 / scale],
      artworkViewport: () => [cx - 400 / scale - 7 / scale, cy - 300 / scale - 7 / scale, cx + 400 / scale + 7 / scale, cy + 300 / scale + 7 / scale],
      drawingBounds: () => [0, 0, 200, 120],
      hopPath: () => false,
      ownerProject: () => null,
      drawItem(ctx, i) { ctx.fillRect(i.x || 0, i.y || 0, i.w || 10, i.h || 6); },
      paintTop() {}
    };
    const I = {
      canvas: mainCanvas, ctx: mainCtx, cache,
      cam: () => [cx, cy, scale, false, 800, 600, dpr],
      setCam(nx, ny, ns, nd = 1) { cx = nx; cy = ny; scale = ns; dpr = nd; },
      bumpRev(newDoc) {
        if (newDoc) { cache.doc = newDoc; cache.all = newDoc.items; }
        rebuildBoxes(cache.doc);
        return ++cache.rev;
      },
      worldToScreen: ([x, y]) => [400 + (x - cx) * scale, 300 + (y - cy) * scale],
      boardTransform() {},
      sync: d => {
        if (d !== cache.doc) { cache.doc = d; cache.all = d.items; cache.rev++; rebuildBoxes(d); }
        return cache;
      },
      query: (d, df, box, keep) => d.items.filter(it => {
        const b = boxes.get(it);
        if (!b || b[0] > box[2] || b[2] < box[0] || b[1] > box[3] || b[3] < box[1]) return false;
        return !keep || keep(it);
      }),
      paintTop() {},
      repaint() { repaints++; },
      surfacesLost() { surfacesLost++; },
      schHost: () => schHost
    };
    return I;
  }

  return {
    GPU, defs, glLog, ctxLog, mainCanvas, makeView,
    setVisible(v) { visible = v; powerCb?.({visible: v}); },
    setPref(m, u = true) { prefMode = m; prefUse = u; },
    get repaints() { return repaints; },
    get surfacesLost() { return surfacesLost; }
  };
}

// 1. Eligibility & renderer mode switching
{
  const h = createHarness();
  const infDoc = {id: "s1", kind: "schematic", sheet: {infinite: true}, items: [
    {id: "w1", kind: "wire", points: [[10, 10], [40, 10]]},
    {id: "j1", kind: "junction", x: 40, y: 10},
    {id: "u1", kind: "part", def: "ic", ref: "U1", value: "AMP", x: 20, y: 20, angle: 0},
    {id: "n1", kind: "netlabel", x: 25, y: 10, text: "SIG"},
    {id: "c1", kind: "textframe", x: 60, y: 10, w: 30, h: 16, text: "Note card"}
  ]};
  const I = h.makeView(infDoc);
  assert.equal(h.GPU.render(I, {id: "b1", kind: "pcb", items: []}, h.defs, {reuseBase: true, noReuse: true}, false), false, "rejects PCB doc");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, print: true, noReuse: true}, false), false, "rejects print");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, purpose: "print", noReuse: true}, false), false, "rejects purpose=print");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, static: true, noReuse: true}, false), false, "rejects static");
  assert.equal(h.GPU.render(I, infDoc, h.defs, null, false), false, "rejects rotated (null opts)");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {noReuse: true}, false), false, "rejects non-editor frame");

  // Explicit 2D rejects cleanly
  h.setPref("2d");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), false, "2d preference stays on 2D");
  assert.equal(h.glLog.draws, 0, "no GPU draw in 2d mode");
  h.setPref("auto", true);

  // Valid editor schematic frame renders on GPU!
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true, "editor schematic renders on GPU");
  assert.ok(h.glLog.draws > 0, "WebGL draw calls submitted");
  assert.equal(h.GPU.status(I).renderer, "gpu");
  assert.equal(h.GPU.diagnosticState(I).state, "gpu");

  // 2. Retained caching: pan/zoom gesture performs 0 scene builds and 0 buffer uploads!
  const before = h.GPU.stats(I), uploadsBefore = h.glLog.bufferData + h.glLog.bufferSubData, texBefore = h.glLog.texUploads;
  I.setCam(55, 42, 4, 1);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  I.setCam(58, 44, 5.2, 1);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  const afterPan = h.GPU.stats(I);
  assert.equal(afterPan.builds, before.builds, "0 scene rebuilds during pan/zoom");
  assert.equal(afterPan.updates, before.updates, "0 scene updates during pan/zoom");
  assert.equal(afterPan.frameUpload, 0, "0 vector GPU bytes uploaded during pan/zoom");
  assert.equal(h.glLog.bufferData + h.glLog.bufferSubData, uploadsBefore, "0 WebGL buffer uploads on camera motion");
  assert.equal(h.glLog.texUploads, texBefore, "0 card/text texture re-uploads during active zoom gesture");

  // 3. Deferred 2× tier upgrade on settle (finishMove / rest frame at higher zoom)!
  assert.equal(h.GPU.pickTier(1.5), 2);
  assert.equal(h.GPU.pickTier(4), 4);
  assert.equal(h.GPU.pickTier(9), 16);
  I.setCam(58, 44, 16, 1);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  const duringZoomTex = h.glLog.texUploads;
  assert.equal(duringZoomTex, texBefore, "zooming across 2× tier boundary defers upgrade while gesture=true");
  h.GPU.finishMove(I);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.glLog.texUploads > duringZoomTex, "settling after gesture upgrades visible textures to higher 2× tier");

  // 4. Incremental wire-only damage updates vector buffers WITHOUT re-uploading viewport text/chrome layers!
  I.setCam(50, 40, 4, 1);
  h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false);
  const buildsPreEdit = h.GPU.stats(I).builds, updatesPreEdit = h.GPU.stats(I).updates, texPreWireEdit = h.glLog.texUploads;
  infDoc.items[0].points = [[10, 10], [45, 10]];
  const fromRev = I.cache.rev, toRev = I.bumpRev();
  h.GPU.damage(I, I.cache, {from: fromRev, to: toRev, changed: [infDoc.items[0]], removed: [], box: [10, 10, 45, 10], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).builds, buildsPreEdit, "incremental damage does not trigger full rebuild");
  assert.equal(h.GPU.stats(I).updates, updatesPreEdit + 1, "incremental damage applies targeted update");
  assert.equal(h.glLog.texUploads, texPreWireEdit, "wire-only incremental damage performs 0 viewport text/chrome texture re-uploads");

  // 5. Hidden/occluded zero-GPU-draw invariant
  const drawsBeforeHide = h.glLog.draws;
  h.setVisible(false);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), false, "hidden window skips GPU render");
  assert.equal(h.glLog.draws, drawsBeforeHide, "zero WebGL draw calls while hidden");
  assert.equal(h.GPU.diagnosticState(I).state, "paused");
  h.setVisible(true);

  // 6. Option A Semantic Zoom LOD: overview cluster headers on infinite sheets vs finite sheets
  const clusterDoc = {
    id: "inf-clusters", kind: "schematic", sheet: {infinite: true},
    items: [
      {id: "f1", kind: "textframe", role: "frame", x: 0, y: 0, w: 60, h: 40, text: "Power Stage"},
      {id: "u10", kind: "part", def: "ic", ref: "U10", value: "LDO", x: 20, y: 20, angle: 0},
      {id: "w10", kind: "wire", points: [[26, 20], [40, 20]]}
    ]
  };
  const I2 = h.makeView(clusterDoc);
  I2.setCam(30, 20, 0.9, 1); // bird's-eye overview zoom (< OVERVIEW_LOW = 1.15)
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I2, clusterDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.ctxLog.texts.some(t => t.text === "Power Stage"), "infinite sheet at overview zoom draws screen-space cluster header");

  // Suppressed under pixelParity
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I2, clusterDoc, h.defs, {reuseBase: true, noReuse: true, pixelParity: true}, false), true);
  assert.ok(!h.ctxLog.texts.some(t => t.text === "Power Stage"), "pixelParity suppresses overview cluster headers");

  // Finite sheet never draws overview cluster headers
  const finiteDoc = {id: "fin1", kind: "schematic", sheet: {size: "Altium A4"}, items: clusterDoc.items.slice()};
  const I3 = h.makeView(finiteDoc);
  I3.setCam(30, 20, 0.9, 1);
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I3, finiteDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(!h.ctxLog.texts.some(t => t.text === "Power Stage"), "finite sheet never draws infinite overview headers");

  // 7. LRU VRAM cap eviction (never evicts current-frame textures; evicts previous-frame textures cleanly)
  globalThis.__waffleSchGpuTexCapMB = 0.08;
  const manyCards = {id: "cards-lru", kind: "schematic", sheet: {infinite: true}, items: []};
  for (let k = 0; k < 12; k++) manyCards.items.push({id: "card" + k, kind: "textframe", x: k * 25, y: 0, w: 20, h: 15, text: "Card " + k});
  const I4 = h.makeView(manyCards);
  I4.setCam(40, 10, 4, 1);
  assert.equal(h.GPU.render(I4, manyCards, h.defs, {reuseBase: true, noReuse: true}, false), true);
  // Pan to reveal later cards in a new frame so earlier cards from frame 1 are evicted under cap.
  I4.setCam(240, 10, 4, 1);
  assert.equal(h.GPU.render(I4, manyCards, h.defs, {reuseBase: true, noReuse: true}, false), true);
  const st4 = h.GPU.stats(I4);
  assert.ok(st4.texEvictions > 0, "LRU evicts previous-frame textures under tight VRAM cap (evictions=" + st4.texEvictions + ")");
  delete globalThis.__waffleSchGpuTexCapMB;

  // 7b. capBytes() hard fallback to 2D, NaN/Infinity card bounds safety, and zero-size canvas hide
  {
    const badDoc = {id: "bad-bounds", kind: "schematic", sheet: {infinite: true}, items: [
      {id: "nanCard", kind: "textframe", x: NaN, y: 0, w: 20, h: 10, text: "NaN"},
      {id: "closedPoly", kind: "graphic", layer: "Bottom", fill: true, closed: true, points: [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]},
      {id: "okCard", kind: "textframe", x: 10, y: 10, w: 100, h: 80, text: "Big card"}
    ]};
    const Ib = h.makeView(badDoc);
    Ib.cache.boxes.set(badDoc.items[0], [NaN, 0, Infinity, 10]);
    assert.equal(h.GPU.render(Ib, badDoc, h.defs, {reuseBase: true, noReuse: true}, false), true, "NaN/Infinity card box does not crash or poison texBytes");
    assert.ok(Number.isFinite(h.GPU.stats(Ib).texBytes), "texBytes remains finite after NaN card box");

    globalThis.__waffleSchGpuCapMB = 1.95; // allows 800x600 backing (1.83 MiB) but not backing + 100x80 card (~2.3 MiB)
    assert.equal(h.GPU.render(Ib, badDoc, h.defs, {reuseBase: true, noReuse: true}, false), false, "exceeding capBytes falls back cleanly to 2D");
    assert.equal(h.GPU.stats(Ib).texBytes, 0, "capBytes fallback releases cached card textures");
    assert.equal(h.GPU.stats(Ib).vpBytes, 0, "capBytes fallback releases viewport layer textures");
    // Panning to an empty area where backing alone fits recovers GPU rendering cleanly!
    Ib.setCam(5000, 5000, 4, 1);
    assert.equal(h.GPU.render(Ib, badDoc, h.defs, {reuseBase: true, noReuse: true}, false), true, "panning to empty area recovers GPU after capBytes fallback");
    Ib.setCam(50, 40, 4, 1);
    delete globalThis.__waffleSchGpuCapMB;

    // Zero backing size hides cleanly
    const origW = h.mainCanvas.width;
    h.mainCanvas.width = 0;
    assert.equal(h.GPU.render(Ib, badDoc, h.defs, {reuseBase: true, noReuse: true}, false), false, "zero canvas width hides and returns false");
    h.mainCanvas.width = origW;
  }

  // 7c. doc.id collision isolation between two distinct document objects sharing id "shared-id"
  {
    const d1 = {id: "shared-id", kind: "schematic", sheet: {infinite: true}, items: [{id: "c", kind: "textframe", x: 10, y: 10, w: 20, h: 10, text: "Doc 1"}]};
    const d2 = {id: "shared-id", kind: "schematic", sheet: {infinite: true}, items: [{id: "c", kind: "textframe", x: 10, y: 10, w: 20, h: 10, text: "Doc 2"}]};
    const Ic = h.makeView(d1);
    h.GPU.render(Ic, d1, h.defs, {reuseBase: true, noReuse: true}, false);
    const up1 = h.glLog.texUploads;
    Ic.sync(d2);
    h.GPU.render(Ic, d2, h.defs, {reuseBase: true, noReuse: true}, false);
    assert.ok(h.glLog.texUploads > up1, "distinct document objects with the same doc.id do not collide in card cache");
  }

  // 7d. Explicit hide(I) hides schematic WebGL canvas & preserves position="relative" if PCB WebGL canvas is shown
  {
    const schEl = h.mainCanvas.parentNode.children.find(c => String(c.className).includes("atrium-gpu-schematic"));
    assert.ok(schEl, "schematic WebGL canvas mounted");
    h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false);
    assert.equal(schEl.style.display, "block");
    // Simulate sibling PCB WebGL canvas already shown (Schematic -> PCB switch): hide(I) must NOT clobber I.canvas.style.position!
    const fakePcb = {className: "atrium-gpu-board", style: {display: "block"}};
    h.mainCanvas.parentNode.children.push(fakePcb);
    h.GPU.hide(I);
    assert.equal(schEl.style.display, "none", "hide(I) hides schematic canvas so PCB renderer is never occluded");
    assert.equal(h.mainCanvas.style.position, "relative", "hide(I) preserves I.canvas.style.position='relative' while sibling PCB WebGL canvas is visible");
    assert.equal(h.GPU.status(I).shown, false);
    h.mainCanvas.parentNode.children.pop();
  }

  // 7e. Freehand pen ink (vector) & highlighter ink (gesture-grouped card) + notesDeferred policy
  {
    let notesVisible = true;
    const mkExt = {
      kind: it => it.kind === "textframe" && it.ink ? "inkStroke" : null,
      policy: () => ({visible: () => notesVisible, hit: () => notesVisible, opacity: 1}),
      localView: () => ({visible: notesVisible, hiddenKinds: new Set(), minimized: new Set()}),
      darkPaper: () => false,
      paint: col => ({line: col === "amber" ? "#9a6510" : "#424d58"}),
      points: it => [[it.x + it.ink.at[0], it.y + it.ink.at[1], it.ink.p], [it.x + it.ink.at[0] + it.ink.path[0], it.y + it.ink.at[1] + it.ink.path[1], it.ink.path[2]]],
      drawLeaders() {}
    };
    const origExt = I.schHost().sch.ext;
    I.schHost().sch.ext = name => name === "markup" ? mkExt : name === "ink" ? {} : origExt(name);
    const inkDoc = {id: "ink-doc", kind: "schematic", sheet: {infinite: true}, items: [
      {id: "pen1", kind: "textframe", x: 0, y: 0, w: 20, h: 6, ink: {brush: "pen", width: 0.4, colour: "ink", p: 160, at: [0, 0], path: [20, 5, 160]}},
      {id: "hi1", kind: "textframe", x: 0, y: 10, w: 15, h: 4, ink: {brush: "highlighter", gesture: "g1", width: 2.0, colour: "amber", p: 128, at: [0, 2], path: [15, 0, 128]}},
      {id: "hi2", kind: "textframe", x: 15, y: 10, w: 10, h: 4, ink: {brush: "highlighter", gesture: "g1", width: 2.0, colour: "amber", p: 128, at: [0, 2], path: [10, 0, 128]}}
    ]};
    // Release prior helper views first so we stay under MAX_VIEWS (6)
    h.GPU.release(I2); h.GPU.release(I3); h.GPU.release(I4);
    const Iink = h.makeView(inkDoc);
    assert.equal(h.GPU.render(Iink, inkDoc, h.defs, {reuseBase: true, noReuse: true}, false), true, "pen & highlighter ink render cleanly");
    assert.equal(h.GPU.stats(Iink).texCount, 1, "pen ink uses vectors and two highlighter strokes sharing one gesture upload exactly 1 grouped card texture");
    const texDeferred = h.glLog.texUploads;
    notesVisible = false;
    assert.equal(h.GPU.render(Iink, inkDoc, h.defs, {reuseBase: true, noReuse: true, notesDeferred: true}, false), true, "notesDeferred renders cleanly without caching hidden ink");
    assert.equal(h.glLog.texUploads, texDeferred, "notesDeferred skips highlighter card texture upload");
    I.schHost().sch.ext = origExt;
    h.GPU.release(Iink);
  }

  // 7f. composite() edge cases (context-lost returns null; undersized backing returns null) & MAX_VIEWS guard
  {
    h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false);
    const origW = h.mainCanvas.width;
    h.mainCanvas.width = 4096; // larger than WebGL backing
    assert.equal(h.GPU.composite(I), null, "composite() returns null when WebGL backing is smaller than 2D canvas");
    h.mainCanvas.width = origW;
    assert.ok(h.GPU.composite(I), "composite() succeeds when WebGL backing covers 2D canvas");
    // Verify agent-snip.js calls WaffleCanvasGPUSchematic.composite(I)
    const snipSrc = fs.readFileSync(path.join(__dirname, "../../app/packages/ai-assistant/agent-snip.js"), "utf8");
    assert.ok(snipSrc.includes("WaffleCanvasGPUSchematic?.composite?.(I)"), "agent-snip.js delegates to WaffleCanvasGPUSchematic.composite(I)");
  }

  // Release temporary views before parked-scene / context-loss lifecycle tests
  h.GPU.release(I);

  // 8. evictDocuments & parked scenes
  const docA = {id: "docA", kind: "schematic", sheet: {infinite: true}, items: [{id: "wa", kind: "wire", points: [[0, 0], [10, 0]]}]};
  const docB = {id: "docB", kind: "schematic", sheet: {infinite: true}, items: [{id: "wb", kind: "wire", points: [[0, 0], [10, 10]]}]};
  const I5 = h.makeView(docA);
  h.GPU.render(I5, docA, h.defs, {reuseBase: true, noReuse: true}, false);
  I5.sync(docB);
  h.GPU.render(I5, docB, h.defs, {reuseBase: true, noReuse: true}, false);
  assert.equal(h.GPU.stats(I5).parked, 1, "switching schematic documents parks previous scene");
  h.GPU.evictDocuments(I5, [docA]);
  assert.equal(h.GPU.stats(I5).parked, 0, "evictDocuments frees closed document's parked scene");

  // 9. composite() returns composited 2D canvas drawing both WebGL & 2D layers
  h.ctxLog.drawImages.length = 0;
  const comp = h.GPU.composite(I5);
  assert.ok(comp && comp.width === 800 && comp.height === 600, "composite() produces full-size merged canvas");
  assert.equal(h.ctxLog.drawImages.length, 2, "composite() draws both bottom WebGL canvas and top 2D canvas");

  // 10. webglcontextlost & webglcontextrestored across 3+ subsequent frames (no frame-2 wedge!)
  const lostCountBefore = h.surfacesLost;
  assert.equal(h.GPU.loseContext(I5), true, "loseContext triggers context loss");
  assert.equal(h.GPU.status(I5).renderer, "2d", "context loss falls back to 2D status");
  assert.equal(h.surfacesLost, lostCountBefore + 1, "surfacesLost notified on context loss");
  assert.equal(h.GPU.render(I5, docB, h.defs, {reuseBase: true, noReuse: true}, false), false, "render falls back to 2D while context lost");
  const glCtx = h.glLog.contexts.at(-1);
  glCtx.getExtension("WEBGL_lose_context").restoreContext();
  for (let frame = 1; frame <= 4; frame++) {
    assert.equal(h.GPU.render(I5, docB, h.defs, {reuseBase: true, noReuse: true}, false), true, "restored frame " + frame + " stays on GPU without wedging");
  }
  assert.equal(h.GPU.stats(I5).restored, 1, "restored counter incremented once");
  assert.equal(h.GPU.status(I5).renderer, "gpu");

  // 11. Clean release frees all WebGL resources
  h.GPU.reset();
  assert.equal(h.GPU.hasView(I), false);
  assert.equal(h.GPU.hasView(I5), false);
  assert.equal(h.glLog.liveTex.size, 0, "zero leaked WebGL textures after reset()");
}

console.log("PASS canvas-gpu-schematic: eligibility, retained vectors, incremental damage, 2x tiers, LRU VRAM cap, evictDocuments, context loss/restore, idle zero-draw, infinite overview LOD, composite.");
