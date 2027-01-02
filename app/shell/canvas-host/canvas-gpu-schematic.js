"use strict";
// WaffleCanvasGPUSchematic: WebGL2 hybrid renderer for editor schematic views (lazy; Option A — Pure Engineering Paper).
// Shares Preferences › Display and energy › Renderer (WaffleCanvasGPUPref) with canvas-gpu.js.
// Print, PDF, SVG, diff views, previews, thumbnails, rotated views, headless/MCP and "2d" mode stay on 2D.
//
//   Two canvases. A WebGL2 canvas sits under I.canvas (same size, pointer-events off). It draws:
//     1. Analytical workspace surround, paper fill and adaptive dot/line grid (SRC.grid);
//     2. Retained instanced vector geometry (wires, wire bands, buses, bus entries, pin stems, symbol
//        bodies/strokes, junctions, No-ERC, power/port/offsheet shapes, sheet borders, opaque pen ink);
//     3. 2×-tiered LRU GPU texture cache (strict VRAM cap) for notebook cards (math, calc, table/widget,
//        richText, image/PDF snips, sheetsymbol, title block, leaders) and world-space schematic text tiles.
//   Top 2D canvas. Cleared transparent each frame for selection handles/grips, hover, rubber-band,
//     marquee, field focus, Agent overlays and Option A infinite-sheet overview cluster headers.
globalThis.WaffleCanvasGPUSchematic = (() => {
  const G = globalThis;
  const now = () => G.performance?.now?.() ?? Date.now();
  const rad = a => (a || 0) * Math.PI / 180;
  const CAP_MB = 256, TEX_CAP_MB = 96, MAX_VIEWS = 6, MAX_LOSSES = 4, TILE_PX = 512, MAX_TEX = 2048;
  const TIERS = [1, 2, 4, 8, 16, 32, 64];
  const PIN_FADE_HIGH = 3.8 / 2.032, PIN_FADE_LOW = 2.4 / 2.032;
  const OVERVIEW_HIGH = 1.65, OVERVIEW_LOW = 1.15;
  const START_WAIT_MS = 6000, START_GESTURE_MS = 300;
  const EMPTY_SET = new Set();

  let force = null, failed = false, failReason = "", themeEpoch = 0;
  const views = new Map(), preparing = new Map();
  const visible = () => WafflePower.visible();
  const decision = (probe = false) => WaffleCanvasGPUPref.decision(probe);
  const wanted = (choice = decision()) => !failed && (force ?? choice?.use === true);
  const capBytes = () => (G.__waffleSchGpuCapMB || CAP_MB) * 1048576;
  const texCapBytes = () => (G.__waffleSchGpuTexCapMB || TEX_CAP_MB) * 1048576;
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const boxesOverlap = (a, b) => a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

  const repaint = (I, cameraChanged = false) => {
    if (!visible()) return;
    if (I?.repaint) I.repaint(cameraChanged);
    else WaffleNavHost.redraw(true);
  };
  G.addEventListener?.("atrium-theme", () => { themeEpoch++; });

  // ------------------------------------------------------------------ colours
  const rgbaCache = new Map();
  let colorParser = null;
  function rgba(c, alpha = 1) {
    const key = c + "|" + alpha;
    let v = rgbaCache.get(key);
    if (v) return v;
    const s = String(c || "").trim();
    let m, r = 0, g = 0, b = 0, a = 1;
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(s))) {
      let h = m[1];
      if (h.length <= 4) h = [...h].map(x => x + x).join("");
      r = parseInt(h.slice(0, 2), 16) / 255; g = parseInt(h.slice(2, 4), 16) / 255; b = parseInt(h.slice(4, 6), 16) / 255;
      if (h.length === 8) a = parseInt(h.slice(6, 8), 16) / 255;
    } else if ((m = /^rgba?\(([^)]+)\)$/i.exec(s))) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      r = p[0] / 255; g = p[1] / 255; b = p[2] / 255; if (p.length > 3 && Number.isFinite(p[3])) a = p[3];
    } else if (G.document) {
      try {
        colorParser ??= (typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : G.document.createElement("canvas")).getContext("2d");
        colorParser.fillStyle = "#000"; colorParser.fillStyle = s;
        const t = colorParser.fillStyle;
        if (t !== s && /^(#|rgb)/.test(t)) { v = rgba(t, alpha); rgbaCache.set(key, v); return v; }
      } catch { /* silent: probe */ }
    }
    v = [r, g, b, clamp01(a * alpha)];
    if (rgbaCache.size > 512) rgbaCache.clear();
    rgbaCache.set(key, v);
    return v;
  }

  // ------------------------------------------------------------------ shaders
  const HEAD = "#version 300 es\nprecision highp float;\nprecision highp int;\n";
  // u_cam = (cx, cy, scale*dpr, scale), u_res = (W, H)
  const CLIP = "uniform vec4 u_cam;uniform vec2 u_res;\n" +
    "vec4 clip(vec2 w){vec2 d=(w-u_cam.xy)*u_cam.z+u_res*.5;return vec4(d.x/u_res.x*2.-1.,1.-d.y/u_res.y*2.,0.,1.);}\n";

  const SRC = {
    // Full-screen paper + adaptive dot/line grid matching WaffleSchAppearance.sheetGrid.
    grid: [HEAD + `void main(){vec2 p=vec2((gl_VertexID&1)==1?3.:-1.,(gl_VertexID&2)==2?3.:-1.);gl_Position=vec4(p,0.,1.);}`,
      HEAD + `uniform vec4 u_cam,u_rect,u_gridCfg;uniform vec2 u_res;uniform vec3 u_ws,u_paper,u_grid;uniform float u_infinite,u_dotPx;out vec4 o;
void main(){
  vec2 px=vec2(gl_FragCoord.x,u_res.y-gl_FragCoord.y),w=u_cam.xy+(px-u_res*.5)/u_cam.z;
  if(u_infinite<.5&&(w.x<u_rect.x||w.x>u_rect.z||w.y<u_rect.y||w.y>u_rect.w)){o=vec4(u_ws,1.);return;}
  float sp=u_gridCfg.x,fac=u_gridCfg.y,fade=u_gridCfg.z,st=u_gridCfg.w;vec3 col=u_paper;
  if(st>.5&&sp>0.){
    float kx=floor(w.x/sp+.5),ky=floor(w.y/sp+.5);
    if(st<1.5){
      vec2 orig=u_res*.5-u_cam.xy*u_cam.z;
      float lx=floor(kx*sp*u_cam.z+orig.x+.5)+.5,ly=floor(ky*sp*u_cam.z+orig.y+.5)+.5,a=0.;
      if(abs(px.x-lx)<.5)a=max(a,mod(abs(kx),fac)<.5?1.:fade);
      if(abs(px.y-ly)<.5)a=max(a,mod(abs(ky),fac)<.5?1.:fade);
      col=mix(u_paper,u_grid,a);
    }else{
      vec2 d=abs((vec2(kx,ky)*sp-u_cam.xy)*u_cam.z+u_res*.5-px);
      if(d.x<=u_dotPx*.5&&d.y<=u_dotPx*.5)col=u_grid;
    }
  }
  o=vec4(col,1.);
}`],
    // Instanced round/butt-cap anti-aliased segments with per-instance RGBA.
    seg: [HEAD + CLIP + `layout(location=0)in vec4 i_seg;layout(location=1)in vec4 i_w;layout(location=2)in vec4 i_rgba;layout(location=3)in vec2 i_st;
out vec2 v_uv;flat out float v_len,v_hw,v_st,v_butt;flat out vec4 v_rgba;
void main(){
  vec2 a=i_seg.xy,d=i_seg.zw-a;float len=length(d);vec2 t=len>0.?d/len:vec2(1.,0.),n=vec2(-t.y,t.x);
  float hw=.5*max(i_w.x,i_w.y/u_cam.w),m=1.5/u_cam.z,e=hw+m;
  bool far=(gl_VertexID&1)==1;float side=(gl_VertexID&2)==2?1.:-1.;
  float along=i_w.z>.5?(far?len+m:-m):(far?len+e:-e);
  v_uv=vec2(along,side*e);v_len=len;v_hw=hw;v_st=i_st.x;v_butt=i_w.z;v_rgba=i_rgba;
  gl_Position=i_st.x<-.5?vec4(2.,2.,2.,1.):clip(a+t*along+n*side*e);
}`, HEAD + `in vec2 v_uv;flat in float v_len,v_hw,v_st,v_butt;flat in vec4 v_rgba;uniform vec4 u_cam;uniform vec3 u_sel;out vec4 o;
void main(){
  float px=1./u_cam.z,c=v_butt>.5?clamp(.5-max(-v_uv.x,v_uv.x-v_len)/px,0.,1.)*clamp(.5-(abs(v_uv.y)-v_hw)/px,0.,1.):
    clamp(.5-(length(vec2(v_uv.x-clamp(v_uv.x,0.,v_len),v_uv.y))-v_hw)/px,0.,1.);
  float a=c*v_rgba.a;if(a<=0.)discard;
  o=vec4((v_st>.5?u_sel:v_rgba.rgb)*a,a);
}`],
    // Filled polygons, rects, circles, arrows, symbol bodies (per-vertex RGBA).
    tri: [HEAD + CLIP + `layout(location=0)in vec2 a_p;layout(location=1)in vec4 a_rgba;layout(location=2)in vec2 a_st;
flat out vec4 v_rgba;flat out float v_st,v_selRep;
void main(){v_rgba=a_rgba;v_st=a_st.x;v_selRep=a_st.y;gl_Position=a_st.x<-.5?vec4(2.,2.,2.,1.):clip(a_p);}`,
      HEAD + `flat in vec4 v_rgba;flat in float v_st,v_selRep;uniform vec3 u_sel;out vec4 o;
void main(){float a=v_rgba.a;if(a<=0.)discard;o=vec4(((v_st>.5&&v_selRep>.5)?u_sel:v_rgba.rgb)*a,a);}`],
    // Instanced anti-aliased discs and rings; negative ringPx keeps own RGBA when selected.
    disc: [HEAD + CLIP + `layout(location=0)in vec4 i_a;layout(location=1)in vec4 i_rgba;layout(location=2)in vec2 i_st;
out vec2 v_p;flat out float v_r,v_st,v_ring,v_keep;flat out vec4 v_rgba;
void main(){
  float rw=abs(i_st.y),r=max(i_a.z,i_a.w/u_cam.w),ring=rw>0.?rw/u_cam.w:0.,e=r+ring*.5+1.5/u_cam.z;
  vec2 s=vec2((gl_VertexID&1)==1?1.:-1.,(gl_VertexID&2)==2?1.:-1.)*e;
  v_p=s;v_r=r;v_st=i_st.x;v_ring=ring;v_keep=i_st.y<0.?1.:0.;v_rgba=i_rgba;
  gl_Position=i_st.x<-.5?vec4(2.,2.,2.,1.):clip(i_a.xy+s);
}`, HEAD + `in vec2 v_p;flat in float v_r,v_st,v_ring,v_keep;flat in vec4 v_rgba;uniform vec4 u_cam;uniform vec3 u_sel;out vec4 o;
void main(){
  float px=1./u_cam.z,d=length(v_p)-v_r,c=v_ring>0.?clamp(.5-(abs(d)-v_ring*.5)/px,0.,1.):clamp(.5-d/px,0.,1.),a=c*v_rgba.a;
  if(a<=0.)discard;o=vec4(((v_st>.5&&v_keep<.5)?u_sel:v_rgba.rgb)*a,a);
}`],
    // Premultiplied RGBA textured world-space quad for 2×-tiered cards and text tiles.
    quad: [HEAD + CLIP + `uniform vec4 u_rect;out vec2 v_uv;
void main(){vec2 c=vec2((gl_VertexID&1)==1?1.:0.,(gl_VertexID&2)==2?1.:0.);v_uv=c;gl_Position=clip(vec2(mix(u_rect.x,u_rect.z,c.x),mix(u_rect.y,u_rect.w,c.y)));}`,
      HEAD + `in vec2 v_uv;uniform sampler2D u_tex;uniform float u_alpha;out vec4 o;
void main(){vec4 t=texture(u_tex,v_uv)*u_alpha;if(t.a<=0.001)discard;o=t;}`]
  };

  function compile(gl, type, src) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s); gl.deleteShader(s); throw Error("shader compile failed: " + log); }
    return s;
  }
  function program(gl, [vs, fs]) {
    const p = gl.createProgram(), a = compile(gl, gl.VERTEX_SHADER, vs), b = compile(gl, gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, a); gl.attachShader(p, b); gl.linkProgram(p); gl.deleteShader(a); gl.deleteShader(b);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { const log = gl.getProgramInfoLog(p); gl.deleteProgram(p); throw Error("program link failed: " + log); }
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
    return {p, u};
  }

  // ------------------------------------------------------------------ dynamic GPU buffers
  const STRIDE = {seg: 12, tri: 6, disc: 8};
  function makeBuf(kind) {
    return {kind, stride: STRIDE[kind], f: null, st: null, n: 0, cap: 0, dead: 0, glCap: 0,
      vao: null, vbo: null, stbo: null, dirtyFrom: 0, dirtyTo: 0, stFrom: 0, stTo: 0};
  }
  function growBuf(b, need) {
    if (need <= b.cap) return;
    let cap = Math.max(64, b.cap);
    while (cap < need) cap <<= 1;
    const f = new Float32Array(cap * b.stride), st = new Float32Array(cap * 2);
    if (b.f) f.set(b.f.subarray(0, b.n * b.stride));
    if (b.st) st.set(b.st.subarray(0, b.n * 2));
    b.f = f; b.st = st; b.cap = cap; b.dirtyFrom = 0; b.dirtyTo = b.n; b.stFrom = 0; b.stTo = b.n;
  }
  function pushSlot(b, vals, st0 = 0, st1 = 0) {
    const at = b.n; growBuf(b, at + 1);
    const off = at * b.stride;
    for (let i = 0; i < b.stride; i++) b.f[off + i] = vals[i];
    b.st[at * 2] = st0; b.st[at * 2 + 1] = st1;
    b.n = at + 1;
    if (b.dirtyTo === b.dirtyFrom) { b.dirtyFrom = at; b.dirtyTo = at + 1; }
    else { if (at < b.dirtyFrom) b.dirtyFrom = at; if (at + 1 > b.dirtyTo) b.dirtyTo = at + 1; }
    if (b.stTo === b.stFrom) { b.stFrom = at; b.stTo = at + 1; }
    else { if (at < b.stFrom) b.stFrom = at; if (at + 1 > b.stTo) b.stTo = at + 1; }
    return at;
  }
  function markBufState(b, first, count, stateVal) {
    if (!b.st || count <= 0) return;
    let changed = false;
    for (let i = first, end = first + count; i < end; i++) {
      const idx = i * 2;
      if (b.st[idx] !== stateVal) { b.st[idx] = stateVal; changed = true; }
    }
    if (!changed) return;
    if (b.stTo === b.stFrom) { b.stFrom = first; b.stTo = first + count; }
    else { if (first < b.stFrom) b.stFrom = first; if (first + count > b.stTo) b.stTo = first + count; }
  }
  function uploadBuf(gl, b) {
    if (!b.n) return 0;
    let bytes = 0;
    if (!b.vao) {
      b.vao = gl.createVertexArray(); b.vbo = gl.createBuffer(); b.stbo = gl.createBuffer();
      gl.bindVertexArray(b.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
      const strideB = b.stride * 4, div = b.kind === "tri" ? 0 : 1;
      if (b.kind === "seg") {
        for (let loc = 0; loc < 3; loc++) {
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, strideB, loc * 16);
          gl.vertexAttribDivisor(loc, 1);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 8, 0); gl.vertexAttribDivisor(3, 1);
      } else if (b.kind === "tri") {
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, strideB, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, strideB, 8);
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 0);
      } else {
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, strideB, 0); gl.vertexAttribDivisor(0, 1);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, strideB, 16); gl.vertexAttribDivisor(1, 1);
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 0); gl.vertexAttribDivisor(2, div);
      }
      gl.bindVertexArray(null);
    }
    if (b.n > b.glCap) {
      const cap = b.glCap ? b.cap : Math.min(b.cap, b.n + 64);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, b.f.subarray(0, cap * b.stride), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
      gl.bufferData(gl.ARRAY_BUFFER, b.st.subarray(0, cap * 2), gl.DYNAMIC_DRAW);
      b.glCap = cap; b.dirtyFrom = b.dirtyTo = 0; b.stFrom = b.stTo = 0;
      bytes = cap * (b.stride + 2) * 4;
    } else {
      if (b.dirtyTo > b.dirtyFrom) {
        const len = (b.dirtyTo - b.dirtyFrom) * b.stride;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, b.dirtyFrom * b.stride * 4, b.f, b.dirtyFrom * b.stride, len);
        bytes += len * 4; b.dirtyFrom = b.dirtyTo = 0;
      }
      if (b.stTo > b.stFrom) {
        const len = (b.stTo - b.stFrom) * 2;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, b.stFrom * 8, b.st, b.stFrom * 2, len);
        bytes += len * 4; b.stFrom = b.stTo = 0;
      }
    }
    return bytes;
  }
  function freeBuf(gl, b) {
    if (!b) return;
    if (gl) { if (b.vao) gl.deleteVertexArray(b.vao); if (b.vbo) gl.deleteBuffer(b.vbo); if (b.stbo) gl.deleteBuffer(b.stbo); }
    b.vao = b.vbo = b.stbo = null; b.f = b.st = null; b.n = b.cap = b.dead = b.glCap = 0;
  }
  const bufBytes = b => b ? b.glCap * (b.stride + 2) * 4 : 0;

  // ------------------------------------------------------------------ simple polygon ear-clipping
  function earclip(pts) {
    const n = pts?.length || 0;
    if (n < 3) return [];
    let area = 0;
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      area += a[0] * b[1] - b[0] * a[1];
    }
    if (Math.abs(area) < 1e-12) return [];
    const idx = Array.from({length: n}, (_, i) => area > 0 ? i : n - 1 - i);
    const out = [];
    const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const inTri = (p, a, b, c) => cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9;
    let guard = n * n;
    while (idx.length > 3 && guard-- > 0) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const prev = pts[idx[(i + idx.length - 1) % idx.length]], cur = pts[idx[i]], next = pts[idx[(i + 1) % idx.length]];
        if (cross(prev, cur, next) <= 1e-10) continue;
        let blocked = false;
        for (let j = 0; j < idx.length; j++) {
          if (j === i || j === (i + idx.length - 1) % idx.length || j === (i + 1) % idx.length) continue;
          if (inTri(pts[idx[j]], prev, cur, next)) { blocked = true; break; }
        }
        if (blocked) continue;
        out.push(prev, cur, next); idx.splice(i, 1); clipped = true; break;
      }
      if (!clipped) break;
    }
    if (idx.length === 3) out.push(pts[idx[0]], pts[idx[1]], pts[idx[2]]);
    return out;
  }

  // ------------------------------------------------------------------ retained schematic geometry emitters
  const CARD_KINDS = new Set(["sheetsymbol", "textframe", "image", "compilemask", "blanket", "directive", "harnessconnector", "signalharness"]);
  const TEXT_KINDS = new Set(["part", "netlabel", "label", "power", "port", "offsheet"]);
  const isOpaquePenInk = (i, H) => {
    const mk = H.sch?.ext?.("markup");
    return !!(mk && mk.kind(i) === "ink" && i.ink?.brush !== "highlighter" && H.sch?.ext?.("ink"));
  };
  const isCardItem = (i, H) => {
    if (!i || i.kind === "imageMarkup") return false;
    if (CARD_KINDS.has(i.kind)) return true;
    const mk = H.sch?.ext?.("markup");
    if (mk?.kind(i)) return !isOpaquePenInk(i, H);
    return false;
  };
  const hasText = (i, H) => {
    if (!i || i.kind === "imageMarkup") return false;
    return TEXT_KINDS.has(i.kind);
  };
  const isVectorItem = (i, H) => {
    if (!i || i.kind === "imageMarkup") return false;
    return i.kind === "wire" || i.kind === "bus" || i.kind === "busentry" || i.kind === "graphic" ||
      i.kind === "part" || i.kind === "junction" || i.kind === "noerc" || i.kind === "power" ||
      i.kind === "port" || i.kind === "offsheet" || i.kind === "netlabel" || isOpaquePenInk(i, H);
  };

  function recordSlot(recs, id, b, first, count) {
    if (!count) return;
    let list = recs.get(id);
    if (!list) recs.set(id, list = []);
    const tail = list.at(-1);
    if (tail && tail[0] === b && tail[1] + tail[2] === first) tail[2] += count;
    else list.push([b, first, count]);
  }
  function emitSeg(recs, id, b, ax, ay, bx, by, w, minPx, col, butt = 0) {
    const at = pushSlot(b, [ax, ay, bx, by, w, minPx, butt, 0, col[0], col[1], col[2], col[3]], 0, 0);
    recordSlot(recs, id, b, at, 1);
  }
  function emitPolyline(recs, id, b, pts, closed, w, minPx, col) {
    if (!pts || pts.length < 2) return;
    const first = b.n;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], p = pts[k];
      pushSlot(b, [a[0], a[1], p[0], p[1], w, minPx, 0, 0, col[0], col[1], col[2], col[3]], 0, 0);
    }
    if (closed && pts.length > 2) {
      const a = pts[pts.length - 1], p = pts[0];
      pushSlot(b, [a[0], a[1], p[0], p[1], w, minPx, 0, 0, col[0], col[1], col[2], col[3]], 0, 0);
    }
    recordSlot(recs, id, b, first, b.n - first);
  }
  function emitPolyFill(recs, id, b, pts, col, selReplace = 0) {
    const tris = earclip(pts);
    if (!tris.length) return;
    const first = b.n;
    for (const p of tris) pushSlot(b, [p[0], p[1], col[0], col[1], col[2], col[3]], 0, selReplace);
    recordSlot(recs, id, b, first, b.n - first);
  }
  function emitDisc(recs, id, b, x, y, r, minR, col, ringPx = 0) {
    const at = pushSlot(b, [x, y, r, minR, col[0], col[1], col[2], col[3]], 0, ringPx);
    recordSlot(recs, id, b, at, 1);
  }
  function sampleCircle(cx, cy, r, segs = 28) {
    const pts = [];
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * Math.PI * 2;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return pts;
  }
  function sampleArc(cx, cy, r, startRad, endRad, ccw) {
    let sweep = endRad - startRad;
    if (ccw) { while (sweep > 0) sweep -= Math.PI * 2; }
    else { while (sweep < 0) sweep += Math.PI * 2; }
    const steps = Math.max(8, Math.min(64, Math.ceil(Math.abs(sweep) * 16 / Math.PI)));
    const pts = [];
    for (let k = 0; k <= steps; k++) {
      const a = startRad + sweep * (k / steps);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return pts;
  }
  function shapePoints(s, H) {
    const curves = H.sch?.ext?.("curves");
    if (curves && (s.ellipse || s.bezier || s.arc)) {
      const e = curves.ellipse(s);
      if (e) {
        const steps = Math.max(16, Math.min(64, Math.ceil(Math.abs(e.sweep) / 8)));
        const pts = [];
        for (let k = 0; k <= steps; k++) pts.push(curves.ellipsePoint(e, e.sweep * k / steps));
        return pts;
      }
      const cp = curves.bezier(s);
      if (cp) return curves.bezierPoints(cp, 16);
      const g = curves.arc(s);
      if (g) return sampleArc(g.x, g.y, g.r, rad(g.start), rad(g.end), false);
    }
    const arc = Waffle.pathArc?.(s);
    if (arc) return sampleArc(arc.c[0], arc.c[1], arc.r, -rad(arc.start), -rad(arc.start + Waffle.arcSweep(arc)), arc.ccw);
    return s.points;
  }
  function collectHopSegments(i, doc, H, hops) {
    const segs = []; let cur = null;
    const rec = {
      beginPath() { cur = null; },
      moveTo(x, y) { cur = [x, y]; },
      lineTo(x, y) { if (cur) segs.push([cur, [x, y]]); cur = [x, y]; },
      arc(cx, cy, r, a0, a1, ccw) {
        const pts = sampleArc(cx, cy, r, a0, a1, ccw);
        for (let k = 1; k < pts.length; k++) segs.push([pts[k - 1], pts[k]]);
        cur = pts.at(-1) || cur;
      }
    };
    return H.hopPath(rec, i, doc, hops) ? segs : null;
  }
  function emitPartVectors(scene, raw, doc, defs, H, proj) {
    const SCH = H.sch, {item: i, def} = H.resolvePart(raw, doc, defs, proj);
    const g = H.partGeom(def, "schematic", i);
    if (!g?.shapes?.length) return;
    const L = scene.levels[3], id = raw.id, a = rad(i.angle || 0), ca = Math.cos(a), sa = Math.sin(a), mx = i.mirror ? -1 : 1;
    const xf = ([x, y]) => { const lx = x * mx; return [i.x + lx * ca - y * sa, i.y + lx * sa + y * ca]; };
    for (const s of g.shapes) {
      if (s.kind === "text" || s.schPaint?.pinNameFallback) continue;
      const p = s.schPaint;
      const defInk = s.style === "pin" ? "#000000" : (s.closed || s.fill || s.kind === "circle") ? SCH.component : SCH.wire;
      const col = rgba(p?.ink || defInk), fillCol = rgba(p?.fill || "#ffffb0");
      const w = p?.width || s.width || 0.254;
      if (s.kind === "circle") {
        const c = xf([s.x, s.y]), pts = sampleCircle(c[0], c[1], s.r, 28);
        if (s.fill) emitPolyFill(scene.recs, id, L.tri, pts, fillCol, 0);
        emitPolyline(scene.recs, id, L.seg, pts, true, w, 1, col);
      } else {
        const rawPts = shapePoints(s, H);
        if (!rawPts?.length) continue;
        const pts = rawPts.map(xf);
        if (s.fill) emitPolyFill(scene.recs, id, L.tri, pts, fillCol, 0);
        emitPolyline(scene.recs, id, L.seg, pts, !!s.closed, w, 1, col);
      }
    }
  }
  function emitPowerVectors(scene, i, H, p) {
    const L = scene.levels[4], id = i.id, col = rgba(p.ink || H.sch.component);
    const rot = -(p.direction || 0) * 90, stem = 2.54, w = 0.2, minPx = 0.85;
    const xf = ([x, y]) => Waffle.world([x, y], {x: i.x, y: i.y, angle: rot});
    const line = pts => emitPolyline(scene.recs, id, L.seg, pts.map(xf), false, w, minPx, col);
    if (!p.offSheet) line([[0, 0], [stem, 0]]);
    switch (p.offSheet ? "offsheet" : p.style) {
      case "offsheet": {
        const tip = p.style === 1 ? 1.27 : 0, back = 1.27 - tip;
        line([[0, 0], [0.508 + tip, 0]]);
        for (const x of [0.508, 1.778]) line([[x + back, -1.27], [x + tip, 0], [x + back, 1.27]]);
        break;
      }
      case 0: { const c = xf([stem + 0.62, 0]); emitPolyline(scene.recs, id, L.seg, sampleCircle(c[0], c[1], 0.62, 20), true, w, minPx, col); break; }
      case 1: case 7: line([[stem - 1, -0.8], [stem, 0], [stem - 1, 0.8]]); break;
      case 2: case 10: line([[stem, -1.27], [stem, 1.27]]); break;
      case 3: line([[stem, -1.27], [stem - 0.3, -0.65], [stem + 0.3, 0.65], [stem, 1.27]]); break;
      case 4: case 8: for (let n = 0; n < 4; n++) { const x = stem + n * 0.762, r = 2.54 - n * 0.762; line([[x, -r], [x, r]]); } break;
      case 5: line([[stem, -1.27], [stem + 1.3, 0], [stem, 1.27], [stem, -1.27]]); break;
      case 6: case 9: line([[stem, -1.27], [stem, 1.27]]); for (const y of [-1, 0, 1]) line([[stem, y], [stem + 0.7, y - 0.6]]); break;
      default: line([[stem, -0.8], [stem, 0.8]]);
    }
  }
  function emitNoErcVectors(scene, i) {
    const L = scene.levels[4], id = i.id, r = 0.8, spec = Array.isArray(i.checks) && i.checks.length > 0;
    const col = rgba(i.color || (spec ? "#d97706" : "#ff0000")), sym = i.symbol || (spec ? "triangle" : "cross");
    const w = sym === "thinCross" ? 0.14 : 0.25, minPx = 0.8;
    const cross = s => {
      emitSeg(scene.recs, id, L.seg, i.x - s, i.y - s, i.x + s, i.y + s, w, minPx, col);
      emitSeg(scene.recs, id, L.seg, i.x - s, i.y + s, i.x + s, i.y - s, w, minPx, col);
    };
    if (sym === "circle") { emitPolyline(scene.recs, id, L.seg, sampleCircle(i.x, i.y, r, 20), true, w, minPx, col); cross(r * 0.5); }
    else if (sym === "triangle") emitPolyline(scene.recs, id, L.seg, [[i.x, i.y - r * 1.15], [i.x + r * 1.05, i.y + r * 0.8], [i.x - r * 1.05, i.y + r * 0.8]], true, w, minPx, col);
    else if (sym === "checkbox") {
      emitPolyline(scene.recs, id, L.seg, [[i.x - r, i.y - r], [i.x + r, i.y - r], [i.x + r, i.y + r], [i.x - r, i.y + r]], true, w, minPx, col);
      emitPolyline(scene.recs, id, L.seg, [[i.x - r * 0.55, i.y], [i.x - r * 0.1, i.y + r * 0.45], [i.x + r * 0.6, i.y - r * 0.45]], false, w, minPx, col);
    } else cross(r);
  }
  function emitOpaqueInkVectors(scene, i, H) {
    const mk = H.sch?.ext?.("markup"), ink = H.sch?.ext?.("ink");
    if (!mk || !ink) return;
    const pts = mk.points(i), style = i.ink;
    if (!pts?.length || !style) return;
    const L = scene.levels[5], id = i.id, col = rgba(mk.paint(style.colour).line);
    const radOf = p => style.width / 2 * (0.25 + 0.75 * p[2] / 255);
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k], r = radOf(p);
      emitDisc(scene.recs, id, L.disc, p[0], p[1], r, 0.5, col, 0);
      if (k === 0) continue;
      const a = pts[k - 1], ra = radOf(a), dx = p[0] - a[0], dy = p[1] - a[1], len = Math.hypot(dx, dy);
      if (!(len > 1e-6)) continue;
      const nx = -dy / len, ny = dx / len;
      emitPolyFill(scene.recs, id, L.tri, [
        [a[0] + nx * ra, a[1] + ny * ra], [a[0] - nx * ra, a[1] - ny * ra],
        [p[0] - nx * r, p[1] - ny * r], [p[0] + nx * r, p[1] + ny * r]
      ], col, 1);
    }
  }
  function emitItemVectors(scene, raw, doc, defs, H, proj, hops, wireColors) {
    const SCH = H.sch, i = doc.schRestored && SCH ? SCH.displayItem(doc, raw) : raw;
    const obj = SCH?.ext?.("objects"), id = raw.id;
    if (i.kind === "wire") {
      const L = scene.levels[1], w = H.schematicStrokeWidth(i), col = rgba(i.schPaint?.ink || SCH.wire);
      const band = wireColors?.get?.(raw.id), bandCol = band ? rgba(band) : null;
      const hopSegs = doc.hopOvers && hops ? collectHopSegments(i, doc, H, hops) : null;
      if (hopSegs) {
        if (bandCol) for (const [a, b] of hopSegs) emitSeg(scene.recs, id, scene.wireBandSeg, a[0], a[1], b[0], b[1], w + H.wireBand, 1, bandCol);
        for (const [a, b] of hopSegs) emitSeg(scene.recs, id, L.seg, a[0], a[1], b[0], b[1], w, 1, col);
      } else {
        const pts = shapePoints(i, H);
        if (bandCol) emitPolyline(scene.recs, id, scene.wireBandSeg, pts, !!i.closed, w + H.wireBand, 1, bandCol);
        emitPolyline(scene.recs, id, L.seg, pts, !!i.closed, w, 1, col);
      }
    } else if (i.kind === "bus" && obj) {
      const bw = typeof i.width === "number" && i.width > 0 ? i.width : typeof i.schPaint?.width === "number" && i.schPaint.width > 0 ? i.schPaint.width : 0.6;
      emitPolyline(scene.recs, id, scene.levels[1].seg, i.points, false, bw, 2, rgba(i.schPaint?.ink || "#000080"));
    } else if (i.kind === "busentry" && obj) {
      emitPolyline(scene.recs, id, scene.levels[1].seg, [[i.x, i.y], obj.busEntryEnd(i)], false, 0.254, 0.8, rgba("#000080"));
    } else if (i.kind === "graphic") {
      const L = scene.levels[H.drawingOrder(i)], pts = shapePoints(i, H);
      if (i.fill && pts?.length >= 3) emitPolyFill(scene.recs, id, L.tri, pts, rgba(i.schPaint?.fill || "#ffffb0"), 0);
      emitPolyline(scene.recs, id, L.seg, pts, !!i.closed, H.schematicStrokeWidth(i), 1, rgba(i.schPaint?.ink || SCH.body));
    } else if (i.kind === "part") {
      emitPartVectors(scene, raw, doc, defs, H, proj);
    } else if (i.kind === "junction") {
      emitDisc(scene.recs, id, scene.levels[4].disc, i.x, i.y, 0.4, 1.9, rgba(i.schPaint?.ink || SCH.body), 0);
    } else if (i.kind === "noerc") {
      emitNoErcVectors(scene, i);
    } else if (i.kind === "power" && obj) {
      emitPowerVectors(scene, i, H, {type: "power", style: obj.POWER[i.style] ?? 2, direction: i.direction || 0, ink: SCH.component});
    } else if ((i.kind === "port" || i.kind === "offsheet") && obj) {
      const off = i.kind === "offsheet", angle = off ? Waffle.offsheetAngle(i) : (i.angle || 0);
      if (off && Waffle.offsheetIO(i.io) === "unspecified") {
        if (i.schPaint?.offSheet) emitPowerVectors(scene, i, H, i.schPaint);
        else {
          const f = {x: i.x, y: i.y, angle: i.angle || 0}, c = rgba(i.harnessType ? "#10589c" : SCH.component);
          for (const dx of [0, 1.1]) emitPolyline(scene.recs, id, scene.levels[4].seg, [[dx, -1.1], [dx + 1.1, 0], [dx, 1.1]].map(q => Waffle.world(q, f)), false, 0.2, 0.8, c);
        }
      } else {
        const s = obj.portShape(i), isH = !!i.harnessType, pts = s.points.map(q => Waffle.world(q, {x: i.x, y: i.y, angle}));
        if (!off) emitPolyFill(scene.recs, id, scene.levels[4].tri, pts, rgba(isH ? "#d4ebff" : "#ffff80"), 0);
        emitPolyline(scene.recs, id, scene.levels[4].seg, pts, true, 0.15, 0.8, rgba(isH ? "#10589c" : SCH.component));
      }
    } else if (i.kind === "netlabel") {
      emitDisc(scene.recs, id, scene.levels[4].disc, i.x, i.y, 0, 2.5, rgba("#ffffff"), -3);
      emitDisc(scene.recs, id, scene.levels[4].disc, i.x, i.y, 0, 2.5, rgba(SCH.wire), 1.4);
    } else if (isOpaquePenInk(i, H)) {
      emitOpaqueInkVectors(scene, i, H);
    }
  }
  function emitBackdropVectors(scene, doc, H) {
    const SCH = H.sch;
    if (!SCH || SCH.isInfinite(doc)) return;
    const p = doc.schDrawing || doc.schRestored?.sheet, [left, top, right, bottom] = SCH.pageBounds(doc);
    const w = right - left, h = bottom - top, sheet = p ? null : SCH.sheetOf(doc);
    const borderCol = rgba("#000000"), recs = scene.recs, id = "__backdrop__";
    emitPolyline(recs, id, scene.backdropSeg, [[left, top], [right, top], [right, bottom], [left, bottom]], true, 0, 1, borderCol);
    if (w > 0 && h > 0 && p?.border !== false && sheet?.border !== false) {
      const inset = Math.min(sheet?.margin || 5.08, w * 0.07, h * 0.07);
      const x = left + inset, y = top + inset, r = right - inset, b = bottom - inset;
      emitPolyline(recs, id, scene.backdropSeg, [[x, y], [r, y], [r, b], [x, b]], true, 0, 1, borderCol);
      if (p?.zones !== false && sheet?.showZones !== false) {
        const cols = Math.max(1, Math.min(32, p?.zonesX || sheet?.zonesX || 6));
        const rows = Math.max(1, Math.min(26, p?.zonesY || sheet?.zonesY || 4));
        for (let k = 1; k < cols; k++) {
          const x0 = x + (r - x) * k / cols;
          emitSeg(recs, id, scene.backdropSeg, x0, top, x0, y, 0, 1, borderCol);
          emitSeg(recs, id, scene.backdropSeg, x0, b, x0, bottom, 0, 1, borderCol);
        }
        for (let k = 1; k < rows; k++) {
          const y0 = y + (b - y) * k / rows;
          emitSeg(recs, id, scene.backdropSeg, left, y0, x, y0, 0, 1, borderCol);
          emitSeg(recs, id, scene.backdropSeg, r, y0, right, y0, 0, 1, borderCol);
        }
      }
    }
    for (const shape of p?.frame || []) {
      if (shape.kind !== "path" || !shape.points?.length) continue;
      if (shape.solid) emitPolyFill(recs, id, scene.backdropTri, shape.points, rgba(shape.fill || "#000000"), 0);
      emitPolyline(recs, id, scene.backdropSeg, shape.points, !!shape.closed, shape.width || 0.15, 0.65, rgba(shape.ink || "#000000"));
    }
  }

  // ------------------------------------------------------------------ scene lifecycle & incremental damage
  function createScene(c, lookSig, wireColorsSig) {
    return {
      cache: c, doc: c.doc, rev: c.rev, lookSig, wireColorsSig, stateKey: "",
      levels: Array.from({length: 6}, () => ({tri: makeBuf("tri"), seg: makeBuf("seg"), disc: makeBuf("disc")})),
      backdropSeg: makeBuf("seg"), backdropTri: makeBuf("tri"), wireBandSeg: makeBuf("seg"),
      recs: new Map(), itemBoxes: new Map(), pendingDamage: [], selLit: new Set(),
      clustersRev: -1, clusters: null, hasMarkup: false
    };
  }
  function sceneBufs(S) {
    const out = [S.backdropSeg, S.backdropTri, S.wireBandSeg];
    for (const L of S.levels) out.push(L.tri, L.seg, L.disc);
    return out;
  }
  function freeScene(gl, S) {
    if (!S) return;
    for (const b of sceneBufs(S)) freeBuf(gl, b);
    S.recs.clear(); S.itemBoxes.clear(); S.pendingDamage.length = 0; S.clusters = null;
  }
  function wireColorSig(wc) {
    if (!wc?.size) return "";
    let s = String(wc.size);
    for (const [k, v] of wc) s += "|" + k + "=" + v;
    return s;
  }
  function moduleSig(H) {
    const sch = H.sch;
    return [themeEpoch, sch?.paper || "", sch?.workspace || "", sch?.grid || "",
      sch?.singleNegation?.() ? 1 : 0, sch?.convertSpecialStrings?.() ? 1 : 0,
      sch?.ext?.("markup") ? 1 : 0, sch?.ext?.("curves") ? 1 : 0,
      G.document?.scripts?.length || 0, G.document?.fonts?.status || ""].join("|");
  }
  function buildScene(st, c, defs, H, opts) {
    const doc = c.doc, wcSig = wireColorSig(opts.wireColors), lSig = moduleSig(H);
    const S = createScene(c, lSig, wcSig);
    const proj = c.project, hops = doc.hopOvers ? H.sch?.ext?.("objects")?.hops?.(doc) : null;
    const mk = H.sch?.ext?.("markup"), t0 = now();
    emitBackdropVectors(S, doc, H);
    for (const item of c.all) {
      const b = c.boxes.get(item);
      if (b) S.itemBoxes.set(item.id, b.slice());
      if (mk?.kind(item)) S.hasMarkup = true;
      if (isVectorItem(item, H)) emitItemVectors(S, item, doc, defs, H, proj, hops, opts.wireColors);
    }
    st.stats.builds++; st.stats.buildMs += now() - t0;
    return S;
  }
  function killItemSlots(S, id) {
    const list = S.recs.get(id);
    if (!list) return;
    for (const [b, first, count] of list) { markBufState(b, first, count, -1); b.dead += count; }
    S.recs.delete(id);
  }
  function sceneNeedsCompaction(S) {
    for (const b of sceneBufs(S)) if (b.n > 256 && b.dead * 2 > b.n) return true;
    return false;
  }
  function updateScene(st, c, defs, H, opts) {
    const lSig = moduleSig(H), wcSig = wireColorSig(opts.wireColors);
    let S = st.scene;
    if (S && S.doc !== c.doc) {
      st.parked.set(S.doc, S);
      while (st.parked.size > 3) {
        const oldest = st.parked.keys().next().value;
        freeScene(st.gl, st.parked.get(oldest)); st.parked.delete(oldest);
      }
      S = st.parked.get(c.doc) || null;
      if (S) st.parked.delete(c.doc);
      st.scene = S;
    }
    const mustRebuild = !S || S.cache !== c || S.lookSig !== lSig || S.wireColorsSig !== wcSig ||
      (S.rev !== c.rev && (!S.pendingDamage.length || c.doc.hopOvers)) || sceneNeedsCompaction(S);
    if (mustRebuild) {
      const prevLook = S?.lookSig, prevDoc = S?.doc;
      freeScene(st.gl, S);
      if (prevDoc !== c.doc || prevLook !== lSig) invalidateDocTextures(st, c.doc);
      else invalidateDocTextures(st, c.doc);
      st.scene = S = buildScene(st, c, defs, H, opts);
      return S;
    }
    if (S.rev === c.rev) return S;
    const t0 = now(), touchedBoxes = [], proj = c.project;
    let ok = true;
    for (const d of S.pendingDamage) {
      if (!d.known && !d.itemsKnown) { ok = false; break; }
      if (d.box) touchedBoxes.push(d.box);
      for (const r of d.removed || []) {
        const id = typeof r === "string" ? r : r.id;
        killItemSlots(S, id);
        const ob = S.itemBoxes.get(id); if (ob) touchedBoxes.push(ob);
        S.itemBoxes.delete(id);
        dropCardTexture(st, c.doc, id);
      }
      for (const item of d.changed || []) {
        const ob = S.itemBoxes.get(item.id); if (ob) touchedBoxes.push(ob);
        killItemSlots(S, item.id);
        const nb = c.boxes.get(item);
        if (nb) { S.itemBoxes.set(item.id, nb.slice()); touchedBoxes.push(nb); }
        else S.itemBoxes.delete(item.id);
        if (isVectorItem(item, H)) emitItemVectors(S, item, c.doc, defs, H, proj, null, opts.wireColors);
        if (H.sch?.ext?.("markup")?.kind(item)) S.hasMarkup = true;
        dropCardTexture(st, c.doc, item.id);
      }
    }
    S.pendingDamage.length = 0;
    if (!ok) {
      freeScene(st.gl, S); invalidateDocTextures(st, c.doc);
      st.scene = S = buildScene(st, c, defs, H, opts);
      return S;
    }
    S.rev = c.rev; S.stateKey = "";
    invalidateTilesInBoxes(st, c.doc, touchedBoxes);
    if (H.sch?.isInfinite(c.doc) && c.doc.sheet?.titleBlock && c.doc.sheet.titleBlock !== "none") {
      dropCardTexture(st, c.doc, "__sheet_chrome__");
    }
    st.stats.updates++; st.stats.updateMs += now() - t0;
    return S;
  }
  function selectionKey(opts) {
    let k = (opts.selected ?? "") + "|" + (opts.highlight ?? "") + "|" + (opts.editing ?? "") + "|";
    if (opts.selectedIds?.size) k += "s" + opts.selectedIds.size + ":" + [...opts.selectedIds].sort().join(",");
    if (opts.schematicHighlightIds?.size) k += "|hl" + opts.schematicHighlightIds.size + ":" + [...opts.schematicHighlightIds].sort().join(",");
    if (opts.hidden?.size) k += "|hd" + [...opts.hidden].sort().join(",");
    if (opts.hide?.size) k += "|hi" + opts.hide.size;
    return k;
  }
  function updateStates(st, S, doc, H, opts) {
    const key = selectionKey(opts);
    if (S.stateKey === key) return;
    S.stateKey = key;
    const nextSelLit = new Set(), changedBoxes = [];
    const scoped = opts.schematicHighlightIds;
    for (const item of S.cache.all) {
      const id = item.id, vis = H.visible(item, opts.hidden) && !opts.hide?.has(item) && opts.editing !== id;
      const sel = H.chosen(item, opts);
      const lit = scoped ? scoped.has(id) : !!(opts.highlight && (item.net || opts.netByWire?.get(id) || (item.kind === "netlabel" ? item.text : "") || (item.kind === "power" || item.kind === "port" || item.kind === "offsheet" ? item.text : "")) === opts.highlight);
      const hot = sel || lit;
      if (hot) nextSelLit.add(id);
      const list = S.recs.get(id);
      if (list) {
        const val = !vis ? -1 : hot ? 1 : 0;
        for (const [b, first, count] of list) markBufState(b, first, count, val);
      }
      if (hasText(item, H) && S.selLit.has(id) !== hot) {
        const box = S.cache.boxes.get(item); if (box) changedBoxes.push(box);
      }
    }
    for (const oldId of S.selLit) {
      if (!nextSelLit.has(oldId)) {
        const box = S.itemBoxes.get(oldId); if (box) changedBoxes.push(box);
      }
    }
    S.selLit = nextSelLit;
    if (changedBoxes.length) invalidateTilesInBoxes(st, doc, changedBoxes);
  }

  // ------------------------------------------------------------------ 2×-tiered GPU texture cache (LRU + VRAM cap)
  function pickTier(pxPerMm) {
    for (let i = 0; i < TIERS.length; i++) if (TIERS[i] >= pxPerMm * 0.92) return TIERS[i];
    return TIERS[TIERS.length - 1];
  }
  function touchTex(st, entry) {
    entry.lastFrame = st.frameNum;
    st.texLru.delete(entry.lruKey);
    st.texLru.set(entry.lruKey, entry);
  }
  function deleteTexEntry(st, entry) {
    if (!entry) return;
    if (entry.tex && st.gl) st.gl.deleteTexture(entry.tex);
    st.texBytes = Math.max(0, st.texBytes - (entry.bytes || 0));
    st.texLru.delete(entry.lruKey);
    if (entry.bucket === "card") st.cardTex.delete(entry.key);
    else if (entry.bucket === "tile") st.tileTex.delete(entry.key);
  }
  function enforceTexCap(st) {
    const cap = texCapBytes();
    if (st.texBytes <= cap) return;
    for (const entry of [...st.texLru.values()]) {
      if (st.texBytes <= cap) break;
      if (entry.lastFrame === st.frameNum && st.texLru.size > 4) continue;
      deleteTexEntry(st, entry);
      st.stats.texEvictions++;
    }
    if (st.texBytes > cap) {
      for (const entry of [...st.texLru.values()]) {
        if (st.texBytes <= cap) break;
        deleteTexEntry(st, entry);
        st.stats.texEvictions++;
      }
    }
  }
  function invalidateDocTextures(st, doc) {
    for (const entry of [...st.texLru.values()]) if (entry.doc === doc) deleteTexEntry(st, entry);
  }
  function dropCardTexture(st, doc, id) {
    const prefix = doc.id + "|c|" + id + "|";
    for (const entry of [...st.cardTex.values()]) if (entry.key.startsWith(prefix)) deleteTexEntry(st, entry);
  }
  function invalidateTilesInBoxes(st, doc, boxes) {
    if (!boxes.length) return;
    for (const entry of [...st.tileTex.values()]) {
      if (entry.doc !== doc) continue;
      for (const b of boxes) { if (boxesOverlap(entry.box, b)) { deleteTexEntry(st, entry); break; } }
    }
  }
  function getScratch(st, w, h) {
    let c = st.scratch;
    if (!c) {
      try { c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : G.document.createElement("canvas"); }
      catch { return null; } // silent: probe
      st.scratch = c;
    }
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  }
  function uploadCanvasTexture(st, canvas, existingTex = null) {
    const gl = st.gl, tex = existingTex || gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    st.stats.texUploads++;
    return tex;
  }
  function buildCardTexture(st, doc, id, box, tier, dpr, drawFn) {
    const maxDim = Math.min(MAX_TEX, st.maxTexSize || MAX_TEX);
    const padMm = 2 / Math.max(0.5, tier / dpr);
    const x0 = box[0] - padMm, y0 = box[1] - padMm, x1 = box[2] + padMm, y1 = box[3] + padMm;
    const bw = Math.max(0.1, x1 - x0), bh = Math.max(0.1, y1 - y0);
    let effTier = tier;
    if (bw * effTier > maxDim) effTier = maxDim / bw;
    if (bh * effTier > maxDim) effTier = maxDim / bh;
    const w = Math.max(1, Math.min(maxDim, Math.ceil(bw * effTier)));
    const h = Math.max(1, Math.min(maxDim, Math.ceil(bh * effTier)));
    const sx = w / bw, sy = h / bh;
    const scratch = getScratch(st, w, h), ctx = scratch?.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, w, h);
    ctx.setTransform(sx, 0, 0, sy, -x0 * sx, -y0 * sy);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    drawFn(ctx, Math.min(sx, sy) / dpr);
    const tex = uploadCanvasTexture(st, scratch), bytes = w * h * 4;
    const key = doc.id + "|c|" + id + "|t";
    const old = st.cardTex.get(key);
    if (old) deleteTexEntry(st, old);
    const entry = {bucket: "card", key, lruKey: key, doc, id, tex, w, h, bytes, tier, box: [x0, y0, x1, y1], lastFrame: st.frameNum};
    st.cardTex.set(key, entry); st.texLru.set(entry.lruKey, entry); st.texBytes += bytes;
    enforceTexCap(st);
    return entry;
  }
  function cardTexture(st, doc, id, box, targetTier, dpr, gesture, drawFn) {
    const key = doc.id + "|c|" + id + "|t";
    const cur = st.cardTex.get(key);
    if (cur) {
      if (gesture || cur.tier === targetTier || (cur.tier > targetTier && cur.tier <= targetTier * 2)) {
        touchTex(st, cur);
        if (cur.tier !== targetTier && gesture) st.needsTierSettle = true;
        return cur;
      }
    }
    return buildCardTexture(st, doc, id, box, targetTier, dpr, drawFn);
  }
  function drawTextOnly(ctx, item, doc, defs, scale, opts, H, pinOnly) {
    const SCH = H.sch, i = doc.schRestored && SCH ? SCH.displayItem(doc, item) : item;
    const selected = H.chosen(item, opts);
    const scoped = opts.schematicHighlightIds;
    const lit = scoped ? scoped.has(item.id) : !!(opts.highlight && (item.net || opts.netByWire?.get(item.id) || (item.kind === "netlabel" || item.kind === "power" || item.kind === "port" || item.kind === "offsheet" ? item.text : "")) === opts.highlight);
    const hot = selected || lit, proj = H.ownerProject(doc, opts.project);
    if (i.kind === "part") {
      const {item: pItem, def} = H.resolvePart(i, doc, defs, proj);
      if (pinOnly) { SCH.pinText(ctx, pItem, def, scale, selected); return; }
      const g = H.partGeom(def, "schematic", pItem);
      if (g?.shapes?.length) {
        ctx.save(); ctx.translate(pItem.x, pItem.y); if (pItem.angle) ctx.rotate(rad(pItem.angle));
        for (const s0 of g.shapes) {
          if (s0.kind !== "text" || s0.schPaint?.pinNameFallback) continue;
          const flip = a => Math.abs(Math.cos(rad(s0.angle || 0))) > 0.5 ? ({left: "right", right: "left"})[a || "left"] || a : a;
          const s = pItem.mirror ? {...s0, x: -s0.x, align: flip(s0.align), ...(s0.schPaint ? {schPaint: {...s0.schPaint, align: flip(s0.schPaint.align)}} : null)} : s0;
          SCH.shape(ctx, Waffle.special(s, pItem, def), scale, selected);
        }
        ctx.restore();
      }
      const pos = H.referencePositions(pItem, def, "schematic", scale);
      const shown = opts.compiledView ? opts.compiledView.displayPart(pItem) : pItem;
      SCH.refs(ctx, Waffle.gateLabel ? Waffle.gateLabel(shown, def) : shown, pos, scale, selected, doc, def, proj, opts.titleBlockParameters);
      SCH.ext?.("objects")?.drawParams?.(ctx, shown, pos, scale, selected, doc, def, proj, opts.titleBlockParameters);
      return;
    }
    if (pinOnly) return;
    const obj = SCH.ext?.("objects"), selCol = SCH.select;
    if (i.kind === "label" || i.kind === "netlabel") {
      SCH.label(ctx, i, scale, hot, doc, proj, opts.titleBlockParameters);
    } else if (i.kind === "power" && obj) {
      const p = {type: "power", style: obj.POWER[i.style] ?? 2, direction: i.direction || 0, showName: i.showName !== false, family: "Times New Roman", size: SCH.fontSize, ink: SCH.component};
      if (p.showName) {
        const rot = -(p.direction || 0) * 90, grounded = p.style === 4 || p.style === 8;
        const gap = p.style === 2 && p.direction === 1 ? 2.54 : grounded ? 5.3 : 3.25;
        const d = Waffle.rotate([1, 0], rot), off = Waffle.rotate([gap, 0], rot);
        SCH.glyph(ctx, i.text, i.x + off[0], i.y + off[1], {...p, angle: 0, align: d[0] > 0.5 ? "left" : d[0] < -0.5 ? "right" : "center", baseline: d[1] > 0.5 ? "top" : d[1] < -0.5 ? "bottom" : "middle"}, scale, hot ? selCol : p.ink);
      }
    } else if ((i.kind === "port" || i.kind === "offsheet") && obj) {
      const off = i.kind === "offsheet", angle = off ? Waffle.offsheetAngle(i) : (i.angle || 0);
      if (off && Waffle.offsheetIO(i.io) === "unspecified") {
        if (i.schPaint?.offSheet) {
          const p = i.schPaint;
          if (p.showName) {
            const rot = -(p.direction || 0) * 90, d = Waffle.rotate([1, 0], rot), offP = Waffle.rotate([3.556, 0], rot);
            SCH.glyph(ctx, i.text, i.x + offP[0], i.y + offP[1], {...p, angle: 0, align: d[0] > 0.5 ? "left" : d[0] < -0.5 ? "right" : "center", baseline: d[1] > 0.5 ? "top" : d[1] < -0.5 ? "bottom" : "middle"}, scale, hot ? selCol : (p.ink || SCH.component));
          }
        } else {
          const f = {x: i.x, y: i.y, angle: i.angle || 0}, at = Waffle.world([2.9, 0], f), turned = ((angle % 360) + 360) % 360;
          obj.text(ctx, i.text, at[0], at[1], {align: turned === 180 ? "right" : "left", angle: turned === 90 || turned === 270 ? -90 : 0, ink: hot ? selCol : (i.harnessType ? "#10589c" : SCH.component), negate: true}, scale);
        }
      } else {
        const s = obj.portShape(i), mid = Waffle.world([s.textX, 0], {x: i.x, y: i.y, angle});
        obj.text(ctx, i.text, mid[0], mid[1], {align: "center", ink: hot ? selCol : (i.harnessType ? "#0b3d6e" : SCH.component), angle: angle % 180 ? -90 : 0, size: SCH.fontSize * 0.9, negate: true}, scale);
      }
      if (i.schPaint?.crossReferences) SCH.crossReferences(ctx, i, scale, hot);
      else if (opts.liveCrossRefs?.get(i.id)) SCH.drawCrossRefText(ctx, i, opts.liveCrossRefs.get(i.id), scale, hot);
    }
  }
  function drawTextBand(I, st, doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, band, alpha) {
    if (alpha <= 0.005) return;
    if (gesture && activeTier !== targetTier) st.needsTierSettle = true;
    const pinOnly = band === "pin", tileMm = TILE_PX / activeTier;
    const tx0 = Math.floor(viewport[0] / tileMm), tx1 = Math.floor(viewport[2] / tileMm);
    const ty0 = Math.floor(viewport[1] / tileMm), ty1 = Math.floor(viewport[3] / tileMm);
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 64) return;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const key = doc.id + "|" + band + "|" + activeTier + "|" + tx + "," + ty;
        let entry = st.tileTex.get(key);
        if (!entry) {
          const box = [tx * tileMm, ty * tileMm, (tx + 1) * tileMm, (ty + 1) * tileMm];
          const items = I.query(doc, defs, box, i => hasText(i, H) && (!pinOnly || i.kind === "part") && H.visible(i, opts.hidden) && !opts.hide?.has(i) && opts.editing !== i.id, false, opts.project);
          if (!items.length) {
            entry = {bucket: "tile", key, lruKey: key, doc, band, tex: null, w: 0, h: 0, bytes: 0, tier: activeTier, box, lastFrame: st.frameNum};
            st.tileTex.set(key, entry); st.texLru.set(entry.lruKey, entry);
            continue;
          }
          const scratch = getScratch(st, TILE_PX, TILE_PX), ctx = scratch?.getContext("2d");
          if (!ctx) continue;
          ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, TILE_PX, TILE_PX);
          ctx.setTransform(activeTier, 0, 0, activeTier, -box[0] * activeTier, -box[1] * activeTier);
          ctx.lineCap = "round"; ctx.lineJoin = "round";
          const tileScale = activeTier / dpr;
          for (const item of items) drawTextOnly(ctx, item, doc, defs, tileScale, opts, H, pinOnly);
          const tex = uploadCanvasTexture(st, scratch), bytes = TILE_PX * TILE_PX * 4;
          entry = {bucket: "tile", key, lruKey: key, doc, band, tex, w: TILE_PX, h: TILE_PX, bytes, tier: activeTier, box, lastFrame: st.frameNum};
          st.tileTex.set(key, entry); st.texLru.set(entry.lruKey, entry); st.texBytes += bytes;
          enforceTexCap(st);
        } else touchTex(st, entry);
        if (entry.tex) drawQuad(st, entry.tex, entry.box, alpha);
      }
    }
  }

  // ------------------------------------------------------------------ WebGL draw passes
  function setCamUniforms(gl, u, cam, W, H) {
    gl.uniform4f(u.u_cam, cam[0], cam[1], cam[2] * cam[6], cam[2]);
    gl.uniform2f(u.u_res, W, H);
  }
  function drawGridPass(st, doc, H, cam, W, Ht, opts) {
    const gl = st.gl, SCH = H.sch, p = doc.schDrawing || doc.schRestored?.sheet;
    const inf = SCH.isInfinite(doc), rect = inf ? [0, 0, 0, 0] : SCH.pageBounds(doc);
    const scale = cam[2], dpr = cam[6];
    let spacing = SCH.visibleGrid(doc), factor = 2, fade = 0, style = 0, dotPx = 1;
    const showGrid = opts.grid !== false && (inf || p?.showGrid !== false);
    if (showGrid && spacing > 0 && scale > 0) {
      while (spacing * scale < 8) spacing *= Math.abs(spacing - 0.254) < 1e-6 ? 5 : 2;
      factor = Math.abs(spacing - 0.254) < 1e-6 ? 5 : 2;
      style = doc.visibleGridStyle === "dots" ? 2 : 1;
      fade = style === 1 ? clamp01((spacing * scale - 8) / 8) : 1;
      if (style === 2) {
        const r = Math.max(1 / scale, Math.min(0.12, spacing * 0.2));
        dotPx = Math.max(1, Math.round(r * scale * dpr));
      }
    }
    const ws = rgba(SCH.workspace), paper = rgba(p?.paper || SCH.paper), grid = rgba(SCH.grid || "#e6e3dc");
    const prog = st.prog.grid, u = prog.u;
    gl.useProgram(prog.p); gl.disable(gl.BLEND);
    setCamUniforms(gl, u, cam, W, Ht);
    gl.uniform4f(u.u_rect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform4f(u.u_gridCfg, spacing, factor, fade, style);
    gl.uniform3f(u.u_ws, ws[0], ws[1], ws[2]);
    gl.uniform3f(u.u_paper, paper[0], paper[1], paper[2]);
    gl.uniform3f(u.u_grid, grid[0], grid[1], grid[2]);
    gl.uniform1f(u.u_infinite, inf ? 1 : 0);
    gl.uniform1f(u.u_dotPx, dotPx);
    gl.bindVertexArray(st.empty); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
  function drawVecBuf(st, b, cam, W, Ht, selRgb) {
    if (!b?.n) return 0;
    const gl = st.gl, bytes = uploadBuf(gl, b);
    const prog = st.prog[b.kind], u = prog.u;
    gl.useProgram(prog.p);
    setCamUniforms(gl, u, cam, W, Ht);
    gl.uniform3f(u.u_sel, selRgb[0], selRgb[1], selRgb[2]);
    gl.bindVertexArray(b.vao);
    if (b.kind === "tri") gl.drawArrays(gl.TRIANGLES, 0, b.n);
    else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.n);
    return bytes;
  }
  function drawQuad(st, tex, rect, alpha = 1) {
    if (!tex) return;
    const gl = st.gl, prog = st.prog.quad, u = prog.u;
    gl.useProgram(prog.p);
    setCamUniforms(gl, u, st.drawCam, st.drawW, st.drawH);
    gl.uniform4f(u.u_rect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform1f(u.u_alpha, alpha);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(u.u_tex, 0);
    gl.bindVertexArray(st.empty); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function drawSheetChromeTex(st, doc, defs, opts, H, viewport, tier, dpr, gesture) {
    const SCH = H.sch, inf = SCH.isInfinite(doc), p = doc.schDrawing || doc.schRestored?.sheet;
    const sheet = p ? null : SCH.sheetOf(doc);
    const hasTitle = sheet && sheet.titleBlock && sheet.titleBlock !== "none";
    const hasZones = !inf && p?.border !== false && sheet?.border !== false && p?.zones !== false && sheet?.showZones !== false;
    const hasFrameText = !!p?.frame?.some(s => s.kind === "text");
    if (!hasTitle && !hasZones && !hasFrameText) return;
    const proj = H.ownerProject(doc, opts.project);
    const ext = inf ? H.drawingBounds(doc, defs, proj) : undefined;
    const b = inf ? SCH.titleBlockBounds?.(doc, defs, proj, ext) : SCH.pageBounds(doc);
    if (!b || !boxesOverlap(b, viewport)) return;
    const entry = cardTexture(st, doc, "__sheet_chrome__", b, tier, dpr, gesture, (ctx, s) => {
      SCH.pageChrome(ctx, doc, s, b, proj, ext, opts.titleBlockParameters);
    });
    if (entry?.tex) drawQuad(st, entry.tex, entry.box, 1);
  }
  function drawCardsForLevel(st, items, doc, defs, opts, H, viewport, tier, dpr, gesture, selectedCards) {
    const unselectedOpts = {...opts, selected: null, selectedIds: EMPTY_SET, imageViewport: viewport};
    for (const item of items) {
      if (!isCardItem(item, H)) continue;
      if (selectedCards.has(item.id)) continue;
      const box = st.scene.cache.boxes.get(item);
      if (!box || !boxesOverlap(box, viewport)) continue;
      const entry = cardTexture(st, doc, item.id, box, tier, dpr, gesture, (ctx, s) => {
        H.drawItem(ctx, item, doc, defs, s, unselectedOpts, false);
      });
      if (entry?.tex) drawQuad(st, entry.tex, entry.box, 1);
    }
  }

  // ------------------------------------------------------------------ Option A overview cluster headers (infinite sheets)
  function drawOverviewHeaders(I, st, doc, defs, opts, H, cam) {
    const SCH = H.sch;
    if (!SCH?.isInfinite(doc) || opts.noOverviewHeaders || opts.pixelParity || opts.print || opts.static) return;
    const scale = cam[2], alpha = clamp01((OVERVIEW_HIGH - scale) / (OVERVIEW_HIGH - OVERVIEW_LOW));
    if (alpha <= 0.01) return;
    const clustersApi = SCH.ext?.("clusters");
    if (!clustersApi) return;
    const S = st.scene;
    if (S.clustersRev !== S.rev) {
      S.clusters = clustersApi.cluster(doc, defs, {drawingBounds: H.drawingBounds(doc, defs, S.cache.project)});
      S.clustersRev = S.rev;
    }
    if (!S.clusters?.length) return;
    const ctx = I.ctx, dpr = cam[6], W = cam[4], Ht = cam[5], placed = [];
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.font = '600 11px system-ui, -apple-system, BlinkMacSystemFont, "DejaVu Sans", sans-serif';
    ctx.textBaseline = "middle"; ctx.textAlign = "left";
    for (const cl of S.clusters) {
      if (!cl.bounds || !cl.name) continue;
      const a = I.worldToScreen([cl.bounds[0], cl.bounds[1]]), b = I.worldToScreen([cl.bounds[2], cl.bounds[3]]);
      if (b[0] < 0 || a[0] > W || b[1] < 0 || a[1] > Ht) continue;
      if (b[0] - a[0] < 24 && b[1] - a[1] < 16) continue;
      const tw = ctx.measureText(cl.name).width, bw = Math.min(220, Math.ceil(tw + 14)), bh = 20;
      const x = Math.round(Math.max(6, Math.min(W - bw - 6, a[0]))), y = Math.round(Math.max(6, Math.min(Ht - bh - 6, a[1] - bh - 4)));
      const box = [x, y, x + bw, y + bh];
      if (placed.some(p => boxesOverlap(p, box))) continue;
      placed.push(box);
      ctx.fillStyle = SCH.paper || "#fffcf8"; ctx.fillRect(x, y, bw, bh);
      ctx.strokeStyle = "#c9c5bc"; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, bh - 1);
      ctx.fillStyle = SCH.wire || "#000080"; ctx.fillText(cl.name, x + 7, y + bh / 2 + 0.5, bw - 14);
    }
    ctx.restore();
  }
  function drawTop2D(I, st, doc, defs, opts, H, cam, selectedCards, viewport) {
    const ctx = I.ctx, W = I.canvas.width, Ht = I.canvas.height, scale = cam[2], SCH = H.sch;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, Ht); ctx.restore();
    I.boardTransform();
    if (opts.selected != null || opts.selectedIds?.size || opts.editing != null) {
      const schBox = (b, gripsOnly = false) => SCH.selection(ctx, b, scale, gripsOnly);
      const obj = SCH.ext?.("objects"), mk = SCH.ext?.("markup"), proj = H.ownerProject(doc, opts.project);
      for (const item of st.scene.cache.all) {
        if (!H.visible(item, opts.hidden) || opts.hide?.has(item)) continue;
        const sel = H.chosen(item, opts);
        if (selectedCards.has(item.id) || opts.editing === item.id) {
          H.drawItem(ctx, item, doc, defs, scale, {...opts, imageViewport: viewport}, false);
          continue;
        }
        if (!sel) continue;
        const b = st.scene.cache.boxes.get(item);
        if (!b || !boxesOverlap(b, viewport)) continue;
        if (item.kind === "part") {
          const {item: pi, def} = H.resolvePart(item, doc, defs, proj), g = H.partGeom(def, "schematic", pi);
          schBox(WaffleCanvas.partBox(pi, g));
          for (const pin of g?.pins || []) if (!pin.hidden) SCH.grip(ctx, Waffle.world([pin.x, pin.y], pi), scale);
        } else if (item.kind === "wire" || item.kind === "bus") {
          for (const pt of item.points || []) SCH.grip(ctx, pt, scale);
        } else if (item.kind === "label" || item.kind === "netlabel") {
          schBox(SCH.labelBox(item, doc, undefined, proj, opts.titleBlockParameters));
        } else if (obj?.KINDS?.has(item.kind)) {
          const rg = obj.grips(item); schBox(obj.box(item), rg.length > 0);
          for (const q of [...obj.hotspots(item), ...rg.map(g => g.at)]) SCH.grip(ctx, q, scale);
        } else if (mk?.kind(item)) {
          const rg = obj?.grips?.(item) || []; schBox(mk.rect(item), rg.length > 0);
          for (const g of rg) SCH.grip(ctx, g.at, scale);
        }
      }
    }
    I.paintTop(doc, defs, opts, null, false, false, undefined, null, null);
    drawOverviewHeaders(I, st, doc, defs, opts, H, cam);
  }

  // ------------------------------------------------------------------ WebGL context & view management
  function glCanvas(docEl, powerPreference, strict) {
    const canvas = docEl.createElement("canvas");
    canvas.width = canvas.height = 1;
    canvas.className = "atrium-gpu-board atrium-gpu-schematic";
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;pointer-events:none;display:none";
    const gl = canvas.getContext("webgl2", {alpha: false, antialias: true, stencil: false, depth: false,
      premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference, failIfMajorPerformanceCaveat: strict});
    return gl ? {canvas, gl} : null;
  }
  function initGl(st) {
    const gl = st.gl, t = now();
    const [maxW, maxH] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    st.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    st.maxW = Math.min(maxW, st.maxTexSize); st.maxH = Math.min(maxH, st.maxTexSize);
    st.prog = {grid: program(gl, SRC.grid), seg: program(gl, SRC.seg), tri: program(gl, SRC.tri), disc: program(gl, SRC.disc), quad: program(gl, SRC.quad)};
    st.empty = gl.createVertexArray();
    st.scene = null; st.parked = new Map(); st.cardTex = new Map(); st.tileTex = new Map(); st.texLru = new Map();
    st.texBytes = 0; st.frameNum = 0; st.backingValid = false; st.needsTierSettle = false; st.lastTier = 0; st.gestureTier = 0;
    st.stats.setupMs = now() - t;
  }
  function cancelPreparation(I) { preparing.get(I)?.cancel(); preparing.delete(I); }
  function cancelSettle(st) { if (st.idle) { clearTimeout(st.idle); st.idle = 0; } st.needsTierSettle = false; st.gestureTier = 0; }
  function hide(I, st = views.get(I)) {
    if (!st) return;
    cancelSettle(st);
    if (!st.shown) return;
    st.canvas.style.display = "none";
    I.canvas.style.position = st.position;
    st.shown = false;
  }
  function destroy(I) {
    cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    hide(I, st);
    const gl = st.gl;
    if (gl) {
      freeScene(gl, st.scene); st.scene = null;
      for (const S of st.parked?.values() || []) freeScene(gl, S);
      st.parked?.clear();
      for (const entry of [...(st.texLru?.values() || [])]) deleteTexEntry(st, entry);
      for (const p of Object.values(st.prog || {})) gl.deleteProgram(p.p);
      if (st.empty) gl.deleteVertexArray(st.empty);
      try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ }
    }
    if (st.scratch) { st.scratch.width = st.scratch.height = 1; st.scratch = null; }
    st.canvas.remove(); WaffleCanvas.resizeBacking(st.canvas, 1, 1);
    views.delete(I);
  }
  function listen(I, st) {
    const c = st.canvas;
    c.addEventListener("webglcontextlost", e => {
      if (views.get(I) !== st || st.canvas !== c) return;
      e.preventDefault(); st.lost = true; st.losses++; hide(I, st);
      if (st.losses > MAX_LOSSES) st.off = "the WebGL context was lost " + st.losses + " times";
      I.surfacesLost?.(); G.WaffleCanvasFast?.invalidate?.(I);
      repaint(I);
    });
    c.addEventListener("webglcontextrestored", () => {
      if (views.get(I) !== st || st.canvas !== c || st.off) return;
      st.lost = false; st.restoring = true;
      repaint(I);
    });
  }
  function replaceCanvas(I, st) {
    const old = st.canvas, made = glCanvas(old.ownerDocument || G.document, st.powerPreference, st.strict);
    if (!made) throw Error("no WebGL2 context");
    try { st.gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ }
    old.replaceWith(made.canvas); WaffleCanvas.resizeBacking(old, 1, 1);
    st.canvas = made.canvas; st.gl = made.gl; st.shown = false; st.place = "";
    listen(I, st);
  }
  function fail(msg) { failed = true; failReason = msg; }
  function getState(I, choice) {
    let st = views.get(I);
    if (st) {
      if (st.lost || st.off) return null;
      if (st.restoring) {
        try { replaceCanvas(I, st); initGl(st); st.stats.restored++; }
        catch (e) { st.off = "restoring the WebGL context failed: " + (e?.message || e); return null; /* silent: probe */ }
        st.restoring = false;
      }
      return st;
    }
    const docEl = G.document, host = I.canvas?.parentNode;
    if (!host || !I.canvas?.isConnected) return null;
    if (!docEl || typeof G.WebGL2RenderingContext !== "function") { fail("WebGL2 is not available"); return null; }
    for (const V of [...views.keys()]) if (!V.canvas?.isConnected) destroy(V);
    if (views.size >= MAX_VIEWS) return null;
    const strict = force !== true && choice?.mode !== "gpu", powerPreference = choice?.powerPreference || "low-power";
    const made = glCanvas(docEl, powerPreference, strict);
    if (!made) { fail("no hardware-accelerated WebGL2 context"); return null; }
    host.insertBefore(made.canvas, I.canvas);
    st = {gl: made.gl, canvas: made.canvas, powerPreference, strict, position: I.canvas.style.position,
      shown: false, place: "", lost: false, losses: 0, restoring: false, off: "", idle: 0,
      stats: {builds: 0, buildMs: 0, updates: 0, updateMs: 0, texUploads: 0, texEvictions: 0, setupMs: 0, restored: 0,
        frameUpload: 0, frames: 0, gestureFrames: 0, lastMs: 0}};
    listen(I, st); views.set(I, st);
    try { initGl(st); }
    catch (e) { fail("the GPU schematic renderer could not start: " + (e?.message || e)); destroy(I); return null; }
    return st;
  }
  function place(I, st, width, height, resizing) {
    const c = I.canvas, g = st.canvas, W = c.width, H = c.height;
    if (W > g.width || H > g.height || (!resizing && (g.width !== W || g.height !== H))) {
      const room = (n, max) => resizing ? Math.min(max, n + (n >> 2)) : n;
      WaffleCanvas.resizeBacking(g, room(W, st.maxW), room(H, st.maxH));
      st.backingValid = false;
    }
    if (!st.backingValid) {
      if (st.gl.drawingBufferWidth !== g.width || st.gl.drawingBufferHeight !== g.height) return false;
      st.backingValid = true;
    }
    const left = I.placedLeft ?? c.offsetLeft, top = I.placedTop ?? c.offsetTop;
    const key = g.width + "x" + g.height + "/" + W + "x" + H + "/" + width + "x" + height + "/" + left + "," + top;
    if (st.place !== key) {
      st.place = key;
      const kx = width / W, ky = height / H, right = (g.width - W) * kx, above = (g.height - H) * ky;
      g.style.left = left + "px"; g.style.top = top - above + "px";
      g.style.width = g.width * kx + "px"; g.style.height = g.height * ky + "px";
      g.style.clipPath = right || above ? "inset(" + above + "px " + right + "px 0 0)" : "";
    }
    if (!st.shown) { g.style.display = "block"; I.canvas.style.position = "relative"; st.shown = true; }
    return true;
  }
  function bytesOf(st) {
    let n = st.texBytes || 0;
    for (const S of [st.scene, ...(st.parked?.values() || [])]) if (S) for (const b of sceneBufs(S)) n += bufBytes(b);
    return n;
  }
  function scheduleTierSettle(I, st) {
    if (!st.needsTierSettle || st.idle || typeof setTimeout !== "function") return;
    st.idle = setTimeout(() => { st.idle = 0; st.needsTierSettle = false; repaint(I, false); }, 140);
  }
  function queuePrepare(I, doc, defs, opts, choice) {
    if (preparing.has(I)) return;
    const wait = {since: now(), moved: -Infinity};
    const queue = () => {
      const id = WaffleIdle.idle(prepare);
      preparing.set(I, {doc, wait, cancel: () => WaffleIdle.cancel(id)});
    };
    const prepare = deadline => {
      preparing.delete(I);
      if (!visible() || !I.canvas?.isConnected || I.cache?.doc !== doc || !wanted()) return;
      if (deadline?.didTimeout) {
        const t = now();
        if (t - wait.since < START_WAIT_MS || t - wait.moved < START_GESTURE_MS) { queue(); return; }
      }
      try {
        const st = getState(I, choice), H = I.schHost?.();
        if (st && H) { const c = I.sync(doc, defs, opts?.project); updateScene(st, c, defs, H, opts); }
      } catch { /* silent: optional-cache */ }
      repaint(I);
    };
    queue();
  }

  // ------------------------------------------------------------------ main render entry
  function drawSchematicFrame(I, st, doc, defs, opts, gesture, H, cam) {
    const gl = st.gl, W = I.canvas.width, Ht = I.canvas.height, scale = cam[2], dpr = cam[6];
    const viewport = H.artworkViewport(), targetTier = pickTier(scale * dpr), SCH = H.sch;
    const activeTier = gesture ? (st.gestureTier || (st.gestureTier = st.lastTier || targetTier)) : (st.gestureTier = 0, st.lastTier = targetTier);
    const selRgb = rgba(SCH.select), S = st.scene;
    const candidates = I.query(doc, defs, viewport, i => isCardItem(i, H) && H.visible(i, opts.hidden) && !opts.hide?.has(i), false, opts.project);
    const levels = [[], [], [], [], [], []], selectedCards = new Set();
    let selCardCount = 0;
    for (const item of candidates) {
      levels[H.drawingOrder(item)].push(item);
      if (H.chosen(item, opts) && selCardCount < 32) { selectedCards.add(item.id); selCardCount++; }
    }
    st.drawCam = cam; st.drawW = W; st.drawH = Ht; st.frameNum++; st.needsTierSettle = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, Ht); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    let uploadBytes = 0;
    drawGridPass(st, doc, H, cam, W, Ht, opts);
    uploadBytes += drawVecBuf(st, S.backdropTri, cam, W, Ht, selRgb);
    uploadBytes += drawVecBuf(st, S.backdropSeg, cam, W, Ht, selRgb);
    drawSheetChromeTex(st, doc, defs, opts, H, viewport, activeTier, dpr, gesture);
    const mk = S.hasMarkup ? SCH.ext?.("markup") : null;
    if (!opts.notesDeferred && mk) {
      const lb = H.drawingBounds(doc, defs, S.cache.project);
      if (lb && boxesOverlap(lb, viewport)) {
        const le = cardTexture(st, doc, "__leaders__", lb, activeTier, dpr, gesture, (ctx, s) => {
          mk.drawLeaders(ctx, doc, defs, {...opts, scale: s, noteIndexes: new Map(), notesPolicy: mk.policy(doc, opts), notesDark: mk.darkPaper(opts)}, lb);
        });
        if (le?.tex) drawQuad(st, le.tex, le.box, 1);
      }
    }
    drawCardsForLevel(st, levels[0], doc, defs, opts, H, viewport, activeTier, dpr, gesture, selectedCards);
    uploadBytes += drawVecBuf(st, S.wireBandSeg, cam, W, Ht, selRgb);
    for (let lv = 1; lv <= 5; lv++) {
      uploadBytes += drawVecBuf(st, S.levels[lv].tri, cam, W, Ht, selRgb);
      uploadBytes += drawVecBuf(st, S.levels[lv].seg, cam, W, Ht, selRgb);
      uploadBytes += drawVecBuf(st, S.levels[lv].disc, cam, W, Ht, selRgb);
      if (lv === 3) {
        const pinAlpha = SCH.isInfinite(doc) && !opts.pixelParity ? clamp01((scale - PIN_FADE_LOW) / (PIN_FADE_HIGH - PIN_FADE_LOW)) : 1;
        drawTextBand(I, st, doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, "pin", pinAlpha);
      }
      if (lv === 4) {
        drawTextBand(I, st, doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, "label", 1);
        drawCardsForLevel(st, levels[4], doc, defs, opts, H, viewport, activeTier, dpr, gesture, selectedCards);
      }
      if (lv === 5) drawCardsForLevel(st, levels[5], doc, defs, opts, H, viewport, activeTier, dpr, gesture, selectedCards);
    }
    gl.bindVertexArray(null);
    st.stats.frameUpload = uploadBytes;
    drawTop2D(I, st, doc, defs, opts, H, cam, selectedCards, viewport);
    if (gesture && st.needsTierSettle) scheduleTierSettle(I, st);
    else if (!gesture) cancelSettle(st);
  }
  function render(I, doc, defs, opts, gesture) {
    if (!visible()) return false;
    if (!I.canvas?.isConnected) { cancelPreparation(I); if (views.has(I)) destroy(I); return false; }
    if (doc?.kind !== "schematic" || !opts || opts.print || opts.purpose === "print" || opts.static || !("reuseBase" in opts || opts.editorPane)) {
      cancelPreparation(I); if (views.has(I)) hide(I); return false;
    }
    const H = I.schHost?.();
    if (!H?.sch) { hide(I); return false; }
    const choice = decision(!failed && force == null);
    if (!wanted(choice)) { cancelPreparation(I); hide(I); return false; }
    const current = views.get(I), strict = force !== true && choice?.mode !== "gpu";
    if (current && (current.powerPreference !== (choice?.powerPreference || "low-power") || current.strict !== strict)) destroy(I);
    for (const V of views.keys()) if (V !== I && !V.canvas?.isConnected) destroy(V);
    const queued = preparing.get(I);
    if (queued && queued.doc !== doc) cancelPreparation(I);
    else if (queued?.wait && gesture) queued.wait.moved = now();
    if (!views.has(I) && !opts.noReuse) { queuePrepare(I, doc, defs, opts, choice); return false; }
    if (preparing.has(I)) cancelPreparation(I);
    const st = getState(I, choice);
    if (!st) { hide(I); return false; }
    try {
      const t0 = now(), cam = I.cam(), [, , , , width, height] = cam;
      if (!width || !height) return false;
      const w = I.canvas.width, h = I.canvas.height;
      if (w > st.maxW || h > st.maxH || w * h * 4 > capBytes()) { hide(I, st); return false; }
      if (!place(I, st, width, height, !!gesture)) { hide(I, st); return false; }
      const c = I.sync(doc, defs, opts.project);
      updateScene(st, c, defs, H, opts);
      updateStates(st, st.scene, doc, H, opts);
      if (bytesOf(st) + w * h * 4 > capBytes()) {
        for (const [d, S] of [...st.parked]) { freeScene(st.gl, S); st.parked.delete(d); }
        enforceTexCap(st);
      }
      drawSchematicFrame(I, st, doc, defs, opts, gesture === true, H, cam);
      st.stats.frames++; if (gesture) st.stats.gestureFrames++;
      st.stats.lastMs = now() - t0;
      return !st.gl.isContextLost();
    } catch (e) {
      if (st.gl?.isContextLost?.()) { hide(I, st); return false; }
      G.console?.error?.("GPU schematic renderer off after an error:", e);
      fail("an error in the GPU schematic renderer: " + (e?.message || e));
      destroy(I);
      return false;
    }
  }

  // ------------------------------------------------------------------ public API
  function damage(I, c, delta) {
    const st = views.get(I);
    if (!st || !c || !delta) return;
    const S = st.scene?.cache === c ? st.scene : [...(st.parked?.values() || [])].find(s => s.cache === c);
    if (S) S.pendingDamage.push(delta);
  }
  function pause(I) { const st = views.get(I); if (st) cancelSettle(st); cancelPreparation(I); }
  function finishMove(I) {
    const st = views.get(I);
    if (!st || !st.needsTierSettle) return;
    cancelSettle(st);
    repaint(I, false);
  }
  function refresh(preferenceChanged = false) {
    if (preferenceChanged) { failed = false; failReason = ""; }
    if (!visible()) return;
    if (!wanted()) {
      for (const I of preparing.keys()) cancelPreparation(I);
      const explicit2D = force == null && decision()?.mode === "2d";
      for (const I of views.keys()) explicit2D ? destroy(I) : hide(I);
    }
    repaint();
  }
  let shownVis = visible();
  WafflePower.onChange(s => {
    if (s.visible === shownVis) return;
    shownVis = s.visible;
    if (shownVis) refresh();
    else { for (const I of preparing.keys()) cancelPreparation(I); for (const st of views.values()) cancelSettle(st); }
  });
  function status(I) {
    const d = decision() || {mode: "auto", use: false, reason: "", device: ""};
    const st = I ? views.get(I) : [...views.values()].find(s => s.shown) || views.values().next().value;
    const onScreen = visible();
    let reason = d.reason;
    if (!onScreen) reason = "the editor window is hidden";
    else if (failed) reason = failReason;
    else if (force === false) reason = "turned off for this session";
    else if (st?.off) reason = st.off;
    else if (st?.lost || st?.restoring) reason = "the WebGL context was lost; it is being restored";
    else if (!st && views.size >= MAX_VIEWS) reason = "more than " + MAX_VIEWS + " schematic views";
    const gpu = onScreen && wanted() && !st?.off && !st?.lost && !st?.restoring && (!!st?.shown || !st);
    return {renderer: gpu ? "gpu" : "2d", reason: gpu ? "" : reason, device: d.device || "", mode: d.mode, forced: force};
  }
  function stats(I, reset) {
    const st = I ? views.get(I) : views.values().next().value;
    if (!st) return null;
    const out = {...st.stats, texBytes: st.texBytes, texCount: st.texLru.size, gpuBytes: bytesOf(st),
      backingBytes: st.canvas.width * st.canvas.height * 4, parked: st.parked.size, lost: st.lost};
    if (reset) { st.stats.frames = 0; st.stats.gestureFrames = 0; st.stats.texUploads = 0; st.stats.texEvictions = 0; }
    return out;
  }
  function diagnosticState(I) {
    const st = views.get(I);
    const state = !visible() ? "paused" : failed ? "error" : st?.lost || st?.restoring ? "context-lost" :
      st?.off ? "disabled" : st?.shown ? "gpu" : "2d";
    return {state, contexts: views.size, warmupPending: preparing.size !== 0,
      losses: st?.losses ?? 0, activeBytes: st ? bytesOf(st) + st.canvas.width * st.canvas.height * 4 : 0,
      parkedScenes: st?.parked.size ?? 0};
  }
  function finish(I) {
    const st = I ? views.get(I) : views.values().next().value;
    if (st && !st.lost && st.shown) st.gl.readPixels(0, 0, 1, 1, st.gl.RGBA, st.gl.UNSIGNED_BYTE, new Uint8Array(4));
  }
  function composite(I) {
    const [V, st] = I ? [I, views.get(I)] : [...views].find(([, s]) => s.shown) || [...views][0] || [];
    if (!st || !st.shown) return null;
    const c = G.document.createElement("canvas"), W = c.width = V.canvas.width, H = c.height = V.canvas.height;
    const g = c.getContext("2d");
    g.drawImage(st.canvas, 0, st.canvas.height - H, W, H, 0, 0, W, H);
    g.drawImage(V.canvas, 0, 0);
    return c;
  }
  function loseContext(I, restoreAfterMs) {
    const st = I ? views.get(I) : views.values().next().value;
    const ext = st?.gl?.getExtension?.("WEBGL_lose_context");
    if (!ext) return false;
    ext.loseContext();
    if (restoreAfterMs != null) setTimeout(() => { try { ext.restoreContext(); } catch { /* silent: best-effort-cleanup */ } }, restoreAfterMs);
    return true;
  }
  function evictDocuments(I, docs) {
    if (!docs?.length) return;
    const set = new Set(docs);
    const queued = preparing.get(I);
    if (queued && set.has(queued.doc)) cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    for (const d of docs) invalidateDocTextures(st, d);
    for (const [d, S] of [...st.parked]) if (set.has(d)) { freeScene(st.gl, S); st.parked.delete(d); }
    if (st.scene && set.has(st.scene.doc)) { freeScene(st.gl, st.scene); st.scene = null; hide(I, st); }
  }
  function reset() {
    for (const I of preparing.keys()) cancelPreparation(I);
    for (const I of views.keys()) destroy(I);
  }
  return Object.freeze({
    render, damage, pause, finishMove, refresh, status, stats, diagnosticState, finish, composite,
    loseContext, evictDocuments, reset, release: destroy,
    hasView: I => views.has(I), enabled: () => wanted(), failed: () => failed,
    enable(v) { failed = false; failReason = ""; force = v == null ? null : !!v; refresh(); },
    pickTier, overviewScale: OVERVIEW_HIGH, pinFadeScale: PIN_FADE_HIGH
  });
})();
WaffleCanvas.registerRenderer(WaffleCanvasGPUSchematic);
