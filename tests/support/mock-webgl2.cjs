"use strict";
// Shared WebGL2 & 2D mock canvas harness for headless GPU renderer unit tests
// (used by tests/canvas/canvas-gpu-perf-596.cjs and tests/canvas/canvas-gpu-schematic.cjs).
function makeMockGL(log = {}) {
  log.draws ??= 0;
  log.drawArrays ??= 0;
  log.drawElements ??= 0;
  log.drawInstanced ??= 0;
  log.clears ??= 0;
  log.readPixels ??= 0;
  log.texUploads ??= 0;
  log.texSubUploads ??= 0;
  log.deletedTex ??= 0;
  log.liveTex ??= new Set();
  log.bufferData ??= 0;
  log.bufferSubData ??= 0;
  log.uploadBytes ??= 0;
  log.deletedBuffers ??= 0;
  log.deletedVaos ??= 0;
  log.deletedPrograms ??= 0;
  log.contexts ??= [];
  let lost = false, nextId = 1;
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, ACTIVE_UNIFORMS: 5,
    ARRAY_BUFFER: 6, ELEMENT_ARRAY_BUFFER: 7, DYNAMIC_DRAW: 8, STATIC_DRAW: 9, STREAM_DRAW: 10,
    FLOAT: 11, SHORT: 12, BYTE: 54, UNSIGNED_BYTE: 13, UNSIGNED_SHORT: 14, UNSIGNED_INT: 15,
    TRIANGLES: 16, TRIANGLE_STRIP: 17, TEXTURE_2D: 18, TEXTURE0: 19, TEXTURE1: 20,
    RGBA: 21, RGBA8: 22, RED: 23, R8: 24, NEAREST: 25, LINEAR: 26, CLAMP_TO_EDGE: 27,
    TEXTURE_MIN_FILTER: 28, TEXTURE_MAG_FILTER: 29, TEXTURE_WRAP_S: 30, TEXTURE_WRAP_T: 31,
    FRAMEBUFFER: 32, COLOR_ATTACHMENT0: 33, FRAMEBUFFER_COMPLETE: 34,
    DEPTH_TEST: 35, CULL_FACE: 36, BLEND: 37, FUNC_ADD: 38, MAX: 39, ONE: 40, ONE_MINUS_SRC_ALPHA: 41,
    STENCIL_TEST: 42, ALWAYS: 43, EQUAL: 44, KEEP: 45, INVERT: 46, ZERO: 47, REPLACE: 48,
    COLOR_BUFFER_BIT: 1, STENCIL_BUFFER_BIT: 2, MAX_VIEWPORT_DIMS: 49, MAX_TEXTURE_SIZE: 50,
    MAX_RENDERBUFFER_SIZE: 51, RENDERER: 52, NO_ERROR: 0, UNPACK_ALIGNMENT: 53,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 55, SCISSOR_TEST: 56,
    drawingBufferWidth: 800, drawingBufferHeight: 600,
    isContextLost: () => lost,
    getParameter(p) {
      if (p === 49) return [4096, 4096];
      if (p === 50 || p === 51) return 2048;
      return "MockGL";
    },
    getError: () => 0,
    createShader() { return {id: nextId++}; },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return !log.failShader; },
    getShaderInfoLog() { return log.failShader ? "mock shader error" : ""; },
    deleteShader() {},
    createProgram() { return {id: nextId++}; },
    attachShader() {},
    linkProgram() {},
    getProgramParameter(p, k) {
      if (k === 5) return 12;
      return !log.failProgram;
    },
    getProgramInfoLog() { return log.failProgram ? "mock link error" : ""; },
    getActiveUniform(p, i) {
      const names = ["u_cam", "u_res", "u_rect", "u_gridCfg", "u_ws", "u_paper", "u_grid", "u_infinite", "u_dotPx", "u_sel", "u_tex", "u_alpha"];
      return {name: names[i] || ("u_" + i)};
    },
    getUniformLocation(p, name) { return name; },
    deleteProgram() { log.deletedPrograms++; },
    useProgram() {},
    uniform1f() {}, uniform1i() {}, uniform2f() {}, uniform3f() {}, uniform4f() {},
    createVertexArray() { return {id: nextId++}; },
    bindVertexArray() {},
    deleteVertexArray() { log.deletedVaos++; },
    createBuffer() { return {id: nextId++}; },
    bindBuffer() {},
    deleteBuffer() { log.deletedBuffers++; },
    bufferData(t, d) { log.bufferData++; log.uploadBytes += d?.byteLength || 0; },
    bufferSubData(t, o, d, first, count) {
      log.bufferSubData++;
      log.uploadBytes += (count || d?.length || 0) * (d?.BYTES_PER_ELEMENT || 4);
    },
    enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture() {
      if (lost) return null;
      const t = {id: nextId++};
      log.liveTex.add(t);
      return t;
    },
    bindTexture() {}, pixelStorei() {}, texParameteri() {}, activeTexture() {}, generateMipmap() {},
    texImage2D() { log.texUploads++; },
    texSubImage2D() { log.texUploads++; log.texSubUploads++; },
    texStorage2D() {},
    createFramebuffer() { return {id: nextId++}; },
    deleteFramebuffer() {}, bindFramebuffer() {}, framebufferTexture2D() {},
    checkFramebufferStatus() { return 34; },
    deleteTexture(t) { log.deletedTex++; log.liveTex.delete(t); },
    viewport() {}, disable() {}, enable() {}, blendEquation() {}, blendFunc() {},
    colorMask() {}, stencilMask() {}, stencilFunc() {}, stencilOp() {}, clearColor() {}, clearStencil() {},
    drawArrays() { log.draws++; log.drawArrays++; },
    drawElements() { log.draws++; log.drawElements++; },
    drawArraysInstanced() { log.draws++; log.drawInstanced++; },
    clear() { log.clears++; },
    readPixels() { log.readPixels++; },
    flush() {},
    fenceSync: () => null,
    getExtension(name) {
      if (name === "WEBGL_lose_context") {
        return {
          loseContext() { lost = true; gl._canvas?.emit?.("webglcontextlost", {preventDefault() {}}); },
          restoreContext() { lost = false; gl._canvas?.emit?.("webglcontextrestored", {}); }
        };
      }
      return null;
    }
  };
  return gl;
}

function makeMock2DCtx(log = {}, canvas = null) {
  log.clears ??= [];
  log.fillRects ??= [];
  log.strokeRects ??= [];
  log.texts ??= [];
  log.drawImages ??= [];
  log.save ??= 0;
  log.restore ??= 0;
  log.stroke ??= 0;
  log.rect ??= 0;
  log.clearRect ??= 0;
  log.drawImage ??= 0;
  const stack = [];
  return {
    canvas, fillStyle: "#000", strokeStyle: "#000", lineWidth: 1, globalAlpha: 1,
    globalCompositeOperation: "source-over", font: "", textAlign: "left",
    textBaseline: "alphabetic", lineCap: "round", lineJoin: "round",
    save() {
      log.save++;
      stack.push({globalAlpha: this.globalAlpha, globalCompositeOperation: this.globalCompositeOperation, strokeStyle: this.strokeStyle, fillStyle: this.fillStyle, lineWidth: this.lineWidth, lineCap: this.lineCap});
    },
    restore() {
      log.restore++;
      const s = stack.pop();
      if (s) Object.assign(this, s);
    },
    setTransform() {}, translate() {}, rotate() {}, scale() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, clip() {},
    rect() { log.rect++; },
    roundRect() { log.rect++; },
    fill() {},
    stroke() { log.stroke++; },
    arcTo() {},
    setLineDash() {},
    clearRect(x, y, w, h) { log.clearRect++; log.clears.push([x, y, w, h]); },
    fillRect(x, y, w, h) { log.fillRects.push([x, y, w, h, this.fillStyle]); },
    strokeRect(x, y, w, h) { log.strokeRects.push([x, y, w, h, this.strokeStyle]); },
    fillText(text, x, y) { log.texts.push({text, x, y, alpha: this.globalAlpha, font: this.font}); },
    measureText(s) { return {width: String(s || "").length * 6, fontBoundingBoxAscent: 80, fontBoundingBoxDescent: 20, alphabeticBaseline: 0, actualBoundingBoxAscent: 70}; },
    drawImage(src, ...args) { log.drawImage++; log.drawImages.push({src, args}); }
  };
}

function makeMockCanvas(w, h, {glLog, ctxLog, docRef, isConnected = true, parentNode = null} = {}) {
  const listeners = new Map();
  let curGl = null, curCtx = null;
  const el = {
    width: w, height: h, clientWidth: w, clientHeight: h, offsetLeft: 0, offsetTop: 0,
    isConnected, style: {position: "", display: ""}, className: "", parentNode,
    get ownerDocument() { return docRef?.current || globalThis.document; },
    setAttribute() {},
    addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    removeEventListener(ev, fn) { const a = listeners.get(ev); if (!a) return; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    emit(ev, arg) { for (const fn of [...(listeners.get(ev) || [])]) fn(arg); },
    remove() { this.isConnected = false; this.parentNode = null; },
    replaceWith(next) {
      if (this.parentNode?.children) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children[idx] = next;
      }
      next.parentNode = this.parentNode; next.isConnected = true;
      this.parentNode = null; this.isConnected = false;
    },
    toDataURL() { return "data:image/png;base64,MOCK"; },
    getContext(kind) {
      if (kind === "webgl2") {
        if (curGl) return curGl;
        if (glLog?.refuseContext) return null;
        curGl = makeMockGL(glLog || {});
        curGl._canvas = el;
        Object.defineProperty(curGl, "drawingBufferWidth", {get: () => el.width});
        Object.defineProperty(curGl, "drawingBufferHeight", {get: () => el.height});
        glLog?.contexts?.push(curGl);
        return curGl;
      }
      return curCtx ||= makeMock2DCtx(ctxLog || {}, el);
    }
  };
  return el;
}

module.exports = {makeMockGL, makeMock2DCtx, makeMockCanvas};
