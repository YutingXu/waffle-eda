"use strict";
// WaffleCanvasGPUSchematic: WebGL2 hybrid renderer for editor schematic views (lazy; Option A — Pure Engineering Paper).
// Shares Preferences › Display and energy › Renderer (WaffleCanvasGPUPref) with canvas-gpu.js.
// Print, PDF, SVG, diff views, previews, thumbnails, rotated views, headless/MCP and "2d" mode stay on 2D.
globalThis.WaffleCanvasGPUSchematic = (() => {
  const G = globalThis, now = () => G.performance?.now?.() ?? Date.now(), rad = a => (a || 0) * Math.PI / 180;
  const CAP_MB = 256, TEX_CAP_MB = 96, MAX_VIEWS = 6, MAX_LOSSES = 4, MAX_TEX = 2048;
  const TIERS = [1, 2, 4, 8, 16, 32, 64], PIN_FADE_HIGH = 3.8 / 2.032, PIN_FADE_LOW = 2.4 / 2.032;
  const OVERVIEW_HIGH = 1.65, OVERVIEW_LOW = 1.15, START_WAIT_MS = 6000, START_GESTURE_MS = 300, SETTLE_BUDGET_MS = 4;
  const EMPTY_SET = new Set();
  let force = null, failed = false, failReason = "", themeEpoch = 0, nextDocUid = 0, nextObjUid = 0;
  const views = new Map(), preparing = new Map(), docUids = new WeakMap(), objUids = new WeakMap();
  const docUid = d => { if (!d || typeof d !== "object") return 0; let id = docUids.get(d); if (!id) docUids.set(d, id = ++nextDocUid); return id; };
  const objUid = o => { if (!o || typeof o !== "object") return 0; let id = objUids.get(o); if (!id) objUids.set(o, id = ++nextObjUid); return id; };
  const visible = () => WafflePower.visible() && G.document?.visibilityState !== "hidden";
  const decision = (probe = false) => WaffleCanvasGPUPref.decision(probe);
  const wanted = (choice = decision()) => !failed && (force ?? choice?.use === true);
  const capBytes = () => (G.__waffleSchGpuCapMB || CAP_MB) * 1048576, texCapBytes = () => (G.__waffleSchGpuTexCapMB || TEX_CAP_MB) * 1048576;
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const boxesOverlap = (a, b) => a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  const finiteBox = b => Array.isArray(b) && b.length >= 4 && Number.isFinite(b[0]) && Number.isFinite(b[1]) && Number.isFinite(b[2]) && Number.isFinite(b[3]);
  const fail = msg => { failed = true; failReason = msg; };
  const repaint = (I, cameraChanged = false) => { if (!visible()) return; if (I?.repaint) I.repaint(cameraChanged); else WaffleNavHost.redraw(true); };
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
  const CLIP = "uniform vec4 u_cam;uniform vec2 u_res;\n" +
    "vec4 clip(vec2 w){vec2 d=(w-u_cam.xy)*u_cam.z+u_res*.5;return vec4(d.x/u_res.x*2.-1.,1.-d.y/u_res.y*2.,0.,1.);}\n";

  const SRC = {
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
    tri: [HEAD + CLIP + `layout(location=0)in vec2 a_p;layout(location=1)in vec4 a_rgba;layout(location=2)in vec2 a_st;
flat out vec4 v_rgba;flat out float v_st,v_selRep;
void main(){v_rgba=a_rgba;v_st=a_st.x;v_selRep=a_st.y;gl_Position=a_st.x<-.5?vec4(2.,2.,2.,1.):clip(a_p);}`,
      HEAD + `flat in vec4 v_rgba;flat in float v_st,v_selRep;uniform vec3 u_sel;out vec4 o;
void main(){float a=v_rgba.a;if(a<=0.)discard;o=vec4(((v_st>.5&&v_selRep>.5)?u_sel:v_rgba.rgb)*a,a);}`],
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
    const p = gl.createProgram(), a = compile(gl, gl.VERTEX_SHADER, vs);
    let b = null;
    try {
      b = compile(gl, gl.FRAGMENT_SHADER, fs);
      gl.attachShader(p, a); gl.attachShader(p, b); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error("program link failed: " + gl.getProgramInfoLog(p));
    } catch (e) {
      if (a) gl.deleteShader(a); if (b) gl.deleteShader(b); gl.deleteProgram(p); throw e;
    }
    gl.deleteShader(a); gl.deleteShader(b);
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
      gl.bindVertexArray(b.vao); gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
      const strideB = b.stride * 4;
      if (b.kind === "seg") {
        for (let loc = 0; loc < 3; loc++) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, strideB, loc * 16); gl.vertexAttribDivisor(loc, 1); }
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo); gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 8, 0); gl.vertexAttribDivisor(3, 1);
      } else if (b.kind === "tri") {
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, strideB, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, strideB, 8);
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 0);
      } else {
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, strideB, 0); gl.vertexAttribDivisor(0, 1);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, strideB, 16); gl.vertexAttribDivisor(1, 1);
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 0); gl.vertexAttribDivisor(2, 1);
      }
      gl.bindVertexArray(null);
    }
    if (b.n > b.glCap) {
      const cap = b.glCap ? b.cap : Math.min(b.cap, b.n + 64);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo); gl.bufferData(gl.ARRAY_BUFFER, b.f.subarray(0, cap * b.stride), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo); gl.bufferData(gl.ARRAY_BUFFER, b.st.subarray(0, cap * 2), gl.DYNAMIC_DRAW);
      b.glCap = cap; b.dirtyFrom = b.dirtyTo = 0; b.stFrom = b.stTo = 0;
      bytes = cap * (b.stride + 2) * 4;
    } else {
      if (b.dirtyTo > b.dirtyFrom) {
        const len = (b.dirtyTo - b.dirtyFrom) * b.stride;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo); gl.bufferSubData(gl.ARRAY_BUFFER, b.dirtyFrom * b.stride * 4, b.f, b.dirtyFrom * b.stride, len);
        bytes += len * 4; b.dirtyFrom = b.dirtyTo = 0;
      }
      if (b.stTo > b.stFrom) {
        const len = (b.stTo - b.stFrom) * 2;
        gl.bindBuffer(gl.ARRAY_BUFFER, b.stbo); gl.bufferSubData(gl.ARRAY_BUFFER, b.stFrom * 8, b.st, b.stFrom * 2, len);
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

  // ------------------------------------------------------------------ item classification & vector emitters
  const CARD_KINDS = new Set(["sheetsymbol", "textframe", "image", "compilemask", "blanket", "directive", "harnessconnector", "signalharness"]);
  const TEXT_KINDS = new Set(["part", "netlabel", "label", "power", "port", "offsheet"]);
  const isOpaquePenInk = (i, H) => {
    const mk = H.sch?.ext?.("markup");
    return !!(mk && mk.kind(i) === "inkStroke" && i.ink?.brush !== "highlighter" && H.sch?.ext?.("ink"));
  };
  const isCardItem = (i, H) => {
    if (!i || i.kind === "imageMarkup") return false;
    if (isOpaquePenInk(i, H)) return false;
    if (CARD_KINDS.has(i.kind)) return true;
    return !!H.sch?.ext?.("markup")?.kind(i);
  };
  const isReactiveCard = i => i?.kind === "textframe" && (i.calculation != null || i.richText != null || i.widget != null ||
    (typeof i.text === "string" && (i.text.includes(".") || i.text.includes("="))));
  const hasText = i => !!i && i.kind !== "imageMarkup" && TEXT_KINDS.has(i.kind);
  const isVectorItem = (i, H) => !!i && i.kind !== "imageMarkup" && (i.kind === "wire" || i.kind === "bus" || i.kind === "busentry" ||
    i.kind === "graphic" || i.kind === "part" || i.kind === "junction" || i.kind === "noerc" || i.kind === "power" ||
    i.kind === "port" || i.kind === "offsheet" || isOpaquePenInk(i, H));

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
    if (!pts || pts.length < 3) return;
    const tris = Waffle.triangulateRing(pts, undefined, "paint");
    if (!tris?.length) return;
    const first = b.n;
    for (const tri of tris) for (const p of tri) pushSlot(b, [p[0], p[1], col[0], col[1], col[2], col[3]], 0, selReplace);
    recordSlot(recs, id, b, first, b.n - first);
  }
  function emitDisc(recs, id, b, x, y, r, minR, col, ringPx = 0) {
    const at = pushSlot(b, [x, y, r, minR, col[0], col[1], col[2], col[3]], 0, ringPx);
    recordSlot(recs, id, b, at, 1);
  }
  function sampleCircle(cx, cy, r, segs = Math.max(24, Math.min(96, Math.ceil((r || 1) * 16)))) {
    const pts = [];
    for (let k = 0; k < segs; k++) { const a = (k / segs) * Math.PI * 2; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    return pts;
  }
  function sampleArc(cx, cy, r, startRad, endRad, ccw) {
    let sweep = endRad - startRad;
    if (ccw) { while (sweep > 0) sweep -= Math.PI * 2; } else { while (sweep < 0) sweep += Math.PI * 2; }
    const steps = Math.max(8, Math.min(96, Math.ceil(Math.abs(sweep) * Math.max(16, Math.min(48, (r || 1) * 8)) / Math.PI)));
    const pts = [];
    for (let k = 0; k <= steps; k++) { const a = startRad + sweep * (k / steps); pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    return pts;
  }
  function shapePoints(s, H) {
    const curves = H.sch?.ext?.("curves");
    if (curves && (s.ellipse || s.bezier || s.arc)) {
      const e = curves.ellipse(s);
      if (e) {
        const steps = Math.max(16, Math.min(96, Math.ceil(Math.abs(e.sweep) / 6)));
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
  function emitPartVectors(scene, raw, doc, defs, H, proj, hideRegionGuides) {
    const SCH = H.sch, {item: i, def} = H.resolvePart(raw, doc, defs, proj);
    const g = H.partGeom(def, "schematic", i);
    if (!g?.shapes?.length) return;
    const L = scene.levels[3], id = raw.id, a = rad(i.angle || 0), ca = Math.cos(a), sa = Math.sin(a), mx = i.mirror ? -1 : 1;
    const xf = ([x, y]) => { const lx = x * mx; return [i.x + lx * ca - y * sa, i.y + lx * sa + y * ca]; };
    for (const s of g.shapes) {
      if (s.kind === "text" || s.schPaint?.pinNameFallback || (hideRegionGuides && s.cutout)) continue;
      const p = s.schPaint;
      const defInk = s.style === "pin" ? "#000000" : (s.closed || s.fill || s.kind === "circle") ? SCH.component : SCH.wire;
      const col = rgba(p?.ink || defInk), fillCol = rgba(p?.fill || "#ffffb0");
      const w = p?.width || s.width || 0.254;
      if (s.kind === "circle") {
        const c = xf([s.x, s.y]), pts = sampleCircle(c[0], c[1], s.r);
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
  function emitPowerVectors(scene, i, H, p, itemAngle = 0) {
    const L = scene.levels[4], id = i.id, col = rgba(p.ink || H.sch.component);
    const rot = itemAngle - (p.direction || 0) * 90, stem = 2.54, w = 0.2, minPx = 0.85;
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
      case 0: { const c = xf([stem + 0.62, 0]); emitPolyline(scene.recs, id, L.seg, sampleCircle(c[0], c[1], 0.62, 24), true, w, minPx, col); break; }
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
    if (sym === "circle") { emitPolyline(scene.recs, id, L.seg, sampleCircle(i.x, i.y, r, 24), true, w, minPx, col); cross(r * 0.5); }
    else if (sym === "triangle") emitPolyline(scene.recs, id, L.seg, [[i.x, i.y - r * 1.15], [i.x + r * 1.05, i.y + r * 0.8], [i.x - r * 1.05, i.y + r * 0.8]], true, w, minPx, col);
    else if (sym === "checkbox") {
      emitPolyline(scene.recs, id, L.seg, [[i.x - r, i.y - r], [i.x + r, i.y - r], [i.x + r, i.y + r], [i.x - r, i.y + r]], true, w, minPx, col);
      emitPolyline(scene.recs, id, L.seg, [[i.x - r * 0.55, i.y], [i.x - r * 0.1, i.y + r * 0.45], [i.x + r * 0.6, i.y - r * 0.45]], false, w, minPx, col);
    } else cross(r);
  }
  function emitOpaqueInkVectors(scene, i, doc, H, opts) {
    const mk = H.sch?.ext?.("markup"), ink = H.sch?.ext?.("ink");
    if (!mk || !ink || opts.notesDeferred) return;
    const pol = mk.policy(doc, opts);
    if (!pol.visible({kind: "inkStroke", id: i.id})) return;
    const pts = mk.points(i), style = i.ink;
    if (!pts?.length || !style) return;
    const L = scene.levels[5], id = i.id, dark = mk.darkPaper(opts);
    const col = rgba(mk.paint(style.colour, dark, "inkStroke").line, pol.opacity);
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
      ], col, 0);
    }
  }
  function emitItemVectors(scene, raw, doc, defs, H, proj, hops, opts) {
    const SCH = H.sch, i = doc.schRestored && SCH ? SCH.displayItem(doc, raw) : raw;
    const obj = SCH?.ext?.("objects"), id = raw.id, wireColors = opts.wireColors;
    if (opts.hideRegionGuides && i.cutout) return;
    if (i.kind === "wire") {
      const L = scene.levels[1], w = H.schematicStrokeWidth(i), col = rgba(i.schPaint?.ink || SCH.wire);
      const band = wireColors?.get?.(raw.id), bandCol = band ? rgba(band) : null;
      const hopSegs = doc.hopOvers && hops ? collectHopSegments(i, doc, H, hops) : null;
      if (hopSegs) {
        if (bandCol) for (const [a, b] of hopSegs) emitSeg(scene.bandRecs, id, scene.wireBandSeg, a[0], a[1], b[0], b[1], w + H.wireBand, 1, bandCol);
        for (const [a, b] of hopSegs) emitSeg(scene.recs, id, L.seg, a[0], a[1], b[0], b[1], w, 1, col);
      } else {
        const pts = shapePoints(i, H);
        if (bandCol) emitPolyline(scene.bandRecs, id, scene.wireBandSeg, pts, !!i.closed, w + H.wireBand, 1, bandCol);
        emitPolyline(scene.recs, id, L.seg, pts, !!i.closed, w, 1, col);
      }
    } else if (i.kind === "bus" && obj) {
      const bw = typeof i.width === "number" && i.width > 0 ? i.width : typeof i.schPaint?.width === "number" && i.schPaint.width > 0 ? i.schPaint.width : 0.6;
      emitPolyline(scene.recs, id, scene.levels[4].seg, i.points, false, bw, 2, rgba(i.schPaint?.ink || "#000080"));
    } else if (i.kind === "busentry" && obj) {
      emitPolyline(scene.recs, id, scene.levels[4].seg, [[i.x, i.y], obj.busEntryEnd(i)], false, 0.254, 0.8, rgba("#000080"));
    } else if (i.kind === "graphic") {
      const L = scene.levels[H.drawingOrder(i)], pts = shapePoints(i, H);
      if (i.fill && pts?.length >= 3) emitPolyFill(scene.recs, id, L.tri, pts, rgba(i.schPaint?.fill || "#ffffb0"), 0);
      emitPolyline(scene.recs, id, L.seg, pts, !!i.closed, H.schematicStrokeWidth(i), 1, rgba(i.schPaint?.ink || SCH.body));
    } else if (i.kind === "part") {
      emitPartVectors(scene, raw, doc, defs, H, proj, !!opts.hideRegionGuides);
    } else if (i.kind === "junction") {
      emitDisc(scene.recs, id, scene.levels[4].disc, i.x, i.y, 0.4, 1.9, rgba(i.schPaint?.ink || SCH.body), 0);
    } else if (i.kind === "noerc") {
      emitNoErcVectors(scene, i);
    } else if (i.kind === "power" && obj) {
      emitPowerVectors(scene, i, H, {type: "power", style: obj.POWER[i.style] ?? 2, direction: i.direction || 0, ink: SCH.component});
    } else if ((i.kind === "port" || i.kind === "offsheet") && obj) {
      const off = i.kind === "offsheet", angle = off ? Waffle.offsheetAngle(i) : (i.angle || 0);
      if (off && Waffle.offsheetIO(i.io) === "unspecified") {
        if (i.schPaint?.offSheet) emitPowerVectors(scene, i, H, i.schPaint, i.angle || 0);
        else {
          const f = {x: i.x, y: i.y, angle: i.angle || 0}, c = rgba(i.harnessType ? "#10589c" : SCH.component);
          for (const dx of [0, 1.1]) emitPolyline(scene.recs, id, scene.levels[4].seg, [[dx, -1.1], [dx + 1.1, 0], [dx, 1.1]].map(q => Waffle.world(q, f)), false, 0.2, 0.8, c);
        }
      } else {
        const s = obj.portShape(i), isH = !!i.harnessType, pts = s.points.map(q => Waffle.world(q, {x: i.x, y: i.y, angle}));
        if (!off) emitPolyFill(scene.recs, id, scene.levels[4].tri, pts, rgba(isH ? "#d4ebff" : "#ffff80"), 0);
        emitPolyline(scene.recs, id, scene.levels[4].seg, pts, true, 0.15, 0.8, rgba(isH ? "#10589c" : SCH.component));
      }
    } else if (isOpaquePenInk(i, H)) {
      emitOpaqueInkVectors(scene, i, doc, H, opts);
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
      emitPolyline(recs, id, scene.backdropSeg, shape.points, !!shape.closed, shape.width ?? 0, 0.65, rgba(shape.ink || "#000000"));
    }
  }

  // ------------------------------------------------------------------ scene lifecycle & incremental damage
  function createScene(c, lookSig, wireColorsSig) {
    return {
      cache: c, doc: c.doc, rev: c.rev, lookSig, wireColorsSig, stateKey: "",
      levels: Array.from({length: 6}, () => ({tri: makeBuf("tri"), seg: makeBuf("seg"), disc: makeBuf("disc")})),
      backdropSeg: makeBuf("seg"), backdropTri: makeBuf("tri"), wireBandSeg: makeBuf("seg"),
      recs: new Map(), bandRecs: new Map(), itemBoxes: new Map(), textState: new Map(), pendingDamage: [],
      pinRev: 0, labelRev: 0, chromeRev: 0, clustersRev: -1, clusters: null, hasMarkup: false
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
    S.recs.clear(); S.bandRecs.clear(); S.itemBoxes.clear(); S.pendingDamage.length = 0; S.clusters = null;
  }
  function mapSig(m) {
    if (!m?.size) return "";
    let s = String(m.size);
    for (const [k, v] of m) s += "|" + k + "=" + v;
    return s;
  }
  function paramSig(p) {
    if (!p || typeof p !== "object") return "";
    const keys = Object.keys(p).sort();
    let s = String(keys.length);
    for (const k of keys) s += "|" + k + "=" + p[k];
    return s;
  }
  function lookSignature(doc, c, H, opts) {
    const sch = H.sch, mk = sch?.ext?.("markup"), pol = mk ? mk.policy(doc, opts) : null;
    const lv = mk?.localView?.(doc);
    return [
      themeEpoch, sch?.paper || "", sch?.workspace || "", sch?.grid || "",
      sch?.singleNegation?.() ? 1 : 0, sch?.convertSpecialStrings?.() ? 1 : 0,
      doc.hopOvers ? 1 : 0, opts.hideRegionGuides ? 1 : 0, opts.notesDeferred ? 1 : 0,
      pol ? (pol.opacity + ":" + (lv?.visible !== false ? 1 : 0) + ":" + [...(lv?.hiddenKinds || [])].sort().join(",") + ":" + [...(lv?.minimized || [])].sort().join(",")) : "",
      H.variantSig?.(c.project) || "",
      opts.compiledView ? (opts.compiledView.instanceId || "") + ":" + (opts.compiledView.rev ?? "") : "",
      WaffleNavHost.units() || "",
      paramSig(opts.titleBlockParameters), paramSig(c.project?.parameters),
      mapSig(opts.liveCrossRefs),
      sch?.ext?.("markup") ? 1 : 0, sch?.ext?.("curves") ? 1 : 0,
      G.document?.scripts?.length || 0, G.document?.fonts?.status || "", new Date().toDateString()
    ].join("|");
  }
  function buildScene(st, c, defs, H, opts) {
    const doc = c.doc, wcSig = mapSig(opts.wireColors), lSig = lookSignature(doc, c, H, opts);
    const S = createScene(c, lSig, wcSig);
    const proj = c.project, hops = doc.hopOvers ? H.sch?.ext?.("objects")?.hops?.(doc) : null;
    const mk = H.sch?.ext?.("markup"), t0 = now();
    emitBackdropVectors(S, doc, H);
    for (const item of c.all) {
      const b = c.boxes.get(item);
      if (b) S.itemBoxes.set(item.id, b.slice());
      if (mk?.kind(item)) S.hasMarkup = true;
      if (isVectorItem(item, H)) emitItemVectors(S, item, doc, defs, H, proj, hops, opts);
    }
    st.stats.builds++; st.stats.buildMs += now() - t0;
    return S;
  }
  function killItemSlots(S, id) {
    for (const map of [S.recs, S.bandRecs]) {
      const list = map.get(id);
      if (!list) continue;
      for (const [b, first, count] of list) { markBufState(b, first, count, -1); b.dead += count; }
      map.delete(id);
    }
  }
  function sceneNeedsCompaction(S) {
    for (const b of sceneBufs(S)) if (b.n > 256 && b.dead * 2 > b.n) return true;
    return false;
  }
  function updateScene(st, c, defs, H, opts) {
    const lSig = lookSignature(c.doc, c, H, opts), wcSig = mapSig(opts.wireColors);
    let S = st.scene;
    if (S && S.doc !== c.doc) {
      st.parked.set(S.doc, S);
      while (st.parked.size > 3) {
        const oldest = st.parked.keys().next().value;
        freeScene(st.gl, st.parked.get(oldest)); st.parked.delete(oldest);
        invalidateDocTextures(st, oldest);
      }
      S = st.parked.get(c.doc) || null;
      if (S) st.parked.delete(c.doc);
      st.scene = S;
    }
    const lookChanged = !S || S.lookSig !== lSig;
    const compactOnly = !!(S && S.cache === c && !lookChanged && S.wireColorsSig === wcSig && S.rev === c.rev && sceneNeedsCompaction(S));
    const mustRebuild = !S || S.cache !== c || lookChanged || S.wireColorsSig !== wcSig ||
      (S.rev !== c.rev && (!S.pendingDamage.length || c.doc.hopOvers)) || compactOnly;
    if (mustRebuild) {
      freeScene(st.gl, S);
      if (!compactOnly) { invalidateDocTextures(st, c.doc); invalidateVpLayers(st); }
      st.scene = S = buildScene(st, c, defs, H, opts);
      return S;
    }
    if (S.rev === c.rev) return S;
    const t0 = now(), proj = c.project, mk = H.sch?.ext?.("markup");
    const hasInfTB = H.sch.isInfinite(c.doc) && H.sch.sheetOf(c.doc)?.titleBlock && H.sch.sheetOf(c.doc).titleBlock !== "none";
    let ok = true, curRev = S.rev, partChanged = false, pinDirty = false, labelDirty = false, chromeDirty = false;
    for (const d of S.pendingDamage) {
      if ((!d.known && !d.itemsKnown) || (d.from != null && d.from !== curRev)) { ok = false; break; }
      if (d.to != null) curRev = d.to;
      for (const r of d.removed || []) {
        const item = r && typeof r === "object" ? (r.item || r) : null, id = typeof r === "string" ? r : r?.id;
        killItemSlots(S, id); S.itemBoxes.delete(id); S.textState.delete(id); dropCardTexture(st, c.doc, id);
        if (item?.kind === "imageMarkup" && item.imageId) dropCardTexture(st, c.doc, item.imageId);
        if (item?.ink?.gesture) dropCardTexture(st, c.doc, "g:" + item.ink.gesture);
        if (item?.kind === "part") { partChanged = true; pinDirty = labelDirty = true; }
        else if (item && hasText(item)) labelDirty = true;
        if (hasInfTB || S.hasMarkup || (item && mk?.kind(item))) chromeDirty = true;
      }
      for (const item of d.changed || []) {
        killItemSlots(S, item.id);
        const nb = c.boxes.get(item);
        if (nb) S.itemBoxes.set(item.id, nb.slice()); else S.itemBoxes.delete(item.id);
        if (isVectorItem(item, H)) emitItemVectors(S, item, c.doc, defs, H, proj, null, opts);
        if (mk?.kind(item)) { S.hasMarkup = true; chromeDirty = true; }
        dropCardTexture(st, c.doc, item.id);
        if (item.kind === "imageMarkup" && item.imageId) dropCardTexture(st, c.doc, item.imageId);
        if (item.ink?.gesture) dropCardTexture(st, c.doc, "g:" + item.ink.gesture);
        if (item.kind === "part") { partChanged = true; pinDirty = labelDirty = true; }
        else if (hasText(item)) labelDirty = true;
        if (hasInfTB || S.hasMarkup) chromeDirty = true;
      }
    }
    S.pendingDamage.length = 0;
    if (!ok || curRev !== c.rev) {
      freeScene(st.gl, S); invalidateDocTextures(st, c.doc); invalidateVpLayers(st);
      st.scene = S = buildScene(st, c, defs, H, opts);
      return S;
    }
    if (partChanged) for (const it of c.all) if (isReactiveCard(it)) dropCardTexture(st, c.doc, it.id);
    if (pinDirty) S.pinRev++;
    if (labelDirty) S.labelRev++;
    if (chromeDirty) S.chromeRev++;
    S.rev = c.rev; S.stateKey = "";
    st.stats.updates++; st.stats.updateMs += now() - t0;
    return S;
  }
  function selectionKey(opts) {
    let k = (opts.selected ?? "") + "|" + (opts.highlight ?? "") + "|" + (opts.editing ?? "") + "|";
    if (opts.selectedIds?.size) k += "s" + opts.selectedIds.size + ":" + [...opts.selectedIds].sort().join(",");
    if (opts.schematicHighlightIds?.size) k += "|hl" + opts.schematicHighlightIds.size + ":" + [...opts.schematicHighlightIds].sort().join(",");
    if (opts.hidden?.size) k += "|hd" + [...opts.hidden].sort().join(",");
    if (opts.hide?.size) {
      const ids = []; for (const h of opts.hide) ids.push(h?.id || ("#" + objUid(h)));
      k += "|hi" + ids.sort().join(",");
    }
    return k;
  }
  function itemHot(item, H, opts) {
    const sel = H.chosen(item, opts);
    if (item.kind === "part") return sel;
    const scoped = opts.schematicHighlightIds;
    const lit = scoped ? scoped.has(item.id) : !!(opts.highlight && (item.net || opts.netByWire?.get(item.id) ||
      (item.kind === "netlabel" || item.kind === "power" || item.kind === "port" || item.kind === "offsheet" ? item.text : "")) === opts.highlight);
    return sel || lit;
  }
  function updateStates(st, S, doc, H, opts) {
    const key = selectionKey(opts);
    if (S.stateKey === key) return;
    S.stateKey = key;
    let pinDirty = false, labelDirty = false;
    for (const item of S.cache.all) {
      const id = item.id, vis = H.visible(item, opts.hidden) && !opts.hide?.has(item) && opts.editing !== id;
      const hot = itemHot(item, H, opts);
      if (item.kind === "part" || hasText(item)) {
        const ts = (vis ? 1 : 0) | (hot ? 2 : 0), prev = S.textState.get(id);
        if (prev !== ts) {
          S.textState.set(id, ts);
          if (prev !== undefined) { if (item.kind === "part") pinDirty = true; labelDirty = true; }
        }
      }
      const list = S.recs.get(id);
      if (list) { const val = !vis ? -1 : hot ? 1 : 0; for (const [b, first, count] of list) markBufState(b, first, count, val); }
      const bList = S.bandRecs.get(id);
      if (bList) { const bVal = vis ? 0 : -1; for (const [b, first, count] of bList) markBufState(b, first, count, bVal); }
    }
    if (pinDirty) S.pinRev++;
    if (labelDirty) S.labelRev++;
  }

  // ------------------------------------------------------------------ 2×-tiered card cache & viewport layers
  function pickTier(pxPerMm) { for (let i = 0; i < TIERS.length; i++) if (TIERS[i] >= pxPerMm * 0.92) return TIERS[i]; return TIERS[TIERS.length - 1]; }
  function touchTex(st, entry) { entry.lastFrame = st.frameNum; st.texLru.delete(entry.lruKey); st.texLru.set(entry.lruKey, entry); }
  function deleteTexEntry(st, entry) {
    if (!entry) return;
    if (entry.tex && st.gl) st.gl.deleteTexture(entry.tex);
    entry.tex = null; st.texBytes = Math.max(0, st.texBytes - (entry.bytes || 0));
    st.texLru.delete(entry.lruKey); st.cardTex.delete(entry.key);
  }
  function enforceTexCap(st, limit = texCapBytes()) {
    if (st.texBytes <= limit) return;
    for (const entry of [...st.texLru.values()]) {
      if (st.texBytes <= limit) break;
      if (entry.lastFrame === st.frameNum) continue;
      deleteTexEntry(st, entry); st.stats.texEvictions++;
    }
  }
  const invalidateDocTextures = (st, doc) => { const uid = docUid(doc); for (const e of [...st.texLru.values()]) if (e.docUid === uid) deleteTexEntry(st, e); };
  const dropCardTexture = (st, doc, id) => { const p = docUid(doc) + "|c|" + id + "|"; for (const e of [...st.cardTex.values()]) if (e.key.startsWith(p)) deleteTexEntry(st, e); };
  function freeVpLayer(st, slot) {
    const v = st.vp?.[slot]; if (!v) return;
    if (v.tex && st.gl) st.gl.deleteTexture(v.tex);
    v.tex = null; v.bytes = 0; v.key = ""; v.box = null; v.empty = false;
  }
  const invalidateVpLayers = (st, includeChrome = true) => { if (!st.vp) return; if (includeChrome) st.vp.chrome.key = ""; st.vp.pin.key = ""; st.vp.label.key = ""; };
  function getScratch(st, key, w, h, docEl) {
    let c = st[key];
    if (!c) { try { c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : (docEl || G.document).createElement("canvas"); } catch { return null; /* silent: probe */ } st[key] = c; }
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  }
  const shrinkScratches = st => { for (const k of ["cardScratch", "vpScratch"]) if (st[k]) st[k].width = st[k].height = 1; };
  function uploadCanvasTexture(st, canvas, existingTex = null) {
    const gl = st.gl;
    if (!gl || gl.isContextLost()) return null;
    const tex = existingTex || gl.createTexture();
    if (!tex) return null;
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
  function buildCardTexture(st, doc, id, hot, box, tier, dpr, pad, drawFn, docEl) {
    if (!finiteBox(box)) return null;
    const maxDim = Math.min(MAX_TEX, st.maxTexSize || MAX_TEX);
    const minPad = 2 / Math.max(0.5, tier / dpr);
    const x0 = Math.min(box[0], box[2]) - Math.max(minPad, pad[0]), y0 = Math.min(box[1], box[3]) - Math.max(minPad, pad[1]);
    const x1 = Math.max(box[0], box[2]) + Math.max(minPad, pad[2]), y1 = Math.max(box[1], box[3]) + Math.max(minPad, pad[3]);
    const bw = x1 - x0, bh = y1 - y0;
    if (!(bw > 0 && bh > 0 && Number.isFinite(bw) && Number.isFinite(bh))) return null;
    let effTier = tier;
    if (bw * effTier > maxDim) effTier = maxDim / bw;
    if (bh * effTier > maxDim) effTier = maxDim / bh;
    const w = Math.max(1, Math.min(maxDim, Math.ceil(bw * effTier)));
    const h = Math.max(1, Math.min(maxDim, Math.ceil(bh * effTier)));
    const sx = w / bw, sy = h / bh;
    const scratch = getScratch(st, "cardScratch", w, h, docEl), ctx = scratch?.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, w, h);
    ctx.setTransform(sx, 0, 0, sy, -x0 * sx, -y0 * sy);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    drawFn(ctx, Math.min(sx, sy) / dpr);
    const tex = uploadCanvasTexture(st, scratch);
    if (!tex) return null;
    const bytes = w * h * 4, uid = docUid(doc), key = uid + "|c|" + id + "|" + (hot ? 1 : 0);
    const old = st.cardTex.get(key);
    if (old) deleteTexEntry(st, old);
    const entry = {key, lruKey: key, docUid: uid, id, tex, w, h, bytes, tier, box: [x0, y0, x1, y1], lastFrame: st.frameNum};
    st.cardTex.set(key, entry); st.texLru.set(entry.lruKey, entry); st.texBytes += bytes;
    enforceTexCap(st);
    return entry;
  }
  function cardTexture(st, doc, id, hot, box, targetTier, dpr, gesture, pad, drawFn, docEl, budget) {
    const uid = docUid(doc), key = uid + "|c|" + id + "|" + (hot ? 1 : 0);
    const cur = st.cardTex.get(key);
    if (cur && cur.tex) {
      if (gesture || cur.tier === targetTier || (cur.tier > targetTier && cur.tier <= targetTier * 2)) {
        touchTex(st, cur);
        if (cur.tier !== targetTier && gesture) st.needsTierSettle = true;
        return cur;
      }
      if (budget && now() - budget.t0 >= SETTLE_BUDGET_MS) {
        touchTex(st, cur);
        budget.more = true;
        return cur;
      }
    }
    return buildCardTexture(st, doc, id, hot, box, targetTier, dpr, pad, drawFn, docEl);
  }
  function drawTextOnly(ctx, item, doc, defs, scale, opts, H, pinOnly) {
    const SCH = H.sch, i = doc.schRestored && SCH ? SCH.displayItem(doc, item) : item;
    const selected = H.chosen(item, opts), hot = itemHot(item, H, opts), proj = H.ownerProject(doc, opts.project);
    if (i.kind === "part") {
      const {item: pItem, def} = H.resolvePart(i, doc, defs, proj);
      const g = H.partGeom(def, "schematic", pItem);
      if (g?.shapes?.length) {
        ctx.save(); ctx.translate(pItem.x, pItem.y); if (pItem.angle) ctx.rotate(rad(pItem.angle));
        for (const s0 of g.shapes) {
          if (s0.kind !== "text" || s0.schPaint?.pinNameFallback) continue;
          const isPin = !!Waffle.isPinText(s0);
          if (pinOnly !== isPin) continue;
          const flip = a => Math.abs(Math.cos(rad(s0.angle || 0))) > 0.5 ? ({left: "right", right: "left"})[a || "left"] || a : a;
          const s = pItem.mirror ? {...s0, x: -s0.x, align: flip(s0.align), ...(s0.schPaint ? {schPaint: {...s0.schPaint, align: flip(s0.schPaint.align)}} : null)} : s0;
          SCH.shape(ctx, Waffle.special(s, pItem, def), scale, selected);
        }
        ctx.restore();
      }
      if (pinOnly) { SCH.pinText(ctx, pItem, def, scale, selected); return; }
      const pos = H.referencePositions(pItem, def, "schematic", scale);
      const shown = opts.compiledView ? opts.compiledView.displayPart(pItem) : pItem;
      SCH.refs(ctx, Waffle.gateLabel(shown, def), pos, scale, selected, doc, def, proj, opts.titleBlockParameters);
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
            const rot = (i.angle || 0) - (p.direction || 0) * 90, d = Waffle.rotate([1, 0], rot), offP = Waffle.rotate([3.556, 0], rot);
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
  function drawViewportLayer(I, st, slot, contentKey, cam, W, Ht, gesture, alpha, hasWorkFn, drawFn) {
    if (alpha <= 0.005) return;
    const v = st.vp[slot];
    const vpKey = contentKey + "|" + cam.join(",") + "|" + W + "x" + Ht;
    if (gesture && v.contentKey === contentKey && v.box) {
      st.needsTierSettle = true;
      if (v.tex) drawQuad(st, v.tex, v.box, alpha);
      return;
    }
    if (v.key !== vpKey) {
      if (!hasWorkFn()) { freeVpLayer(st, slot); v.key = vpKey; v.contentKey = contentKey; v.empty = true; return; }
      const scratch = getScratch(st, "vpScratch", W, Ht, I.canvas.ownerDocument), ctx = scratch?.getContext("2d");
      if (!ctx) return;
      const scale = cam[2], dpr = cam[6], k = scale * dpr;
      const wx0 = cam[0] - W / (2 * k), wy0 = cam[1] - Ht / (2 * k), wx1 = cam[0] + W / (2 * k), wy1 = cam[1] + Ht / (2 * k);
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, Ht);
      ctx.setTransform(k, 0, 0, k, W / 2 - cam[0] * k, Ht / 2 - cam[1] * k);
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      drawFn(ctx, scale, [wx0, wy0, wx1, wy1]);
      const tex = uploadCanvasTexture(st, scratch, v.tex);
      if (!tex) return;
      v.tex = tex; v.bytes = W * Ht * 4; v.box = [wx0, wy0, wx1, wy1]; v.key = vpKey; v.contentKey = contentKey; v.empty = false;
    }
    if (v.tex && v.box) drawQuad(st, v.tex, v.box, alpha);
  }

  // ------------------------------------------------------------------ WebGL draw passes
  function setCamUniforms(gl, u, cam, W, Ht) {
    gl.uniform4f(u.u_cam, cam[0], cam[1], cam[2] * cam[6], cam[2]);
    gl.uniform2f(u.u_res, W, Ht);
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
    const ws = rgba(SCH.workspace), paper = rgba(inf ? SCH.paper : (p?.paper || SCH.paper)), grid = rgba(SCH.grid || "#e6e3dc");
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
  function drawCardsForLevel(I, st, items, doc, defs, opts, H, viewport, tier, dpr, gesture, budget) {
    if (!items.length) return;
    const mk = H.sch?.ext?.("markup"), notesPolicy = mk ? mk.policy(doc, opts) : null, notesDark = mk ? mk.darkPaper(opts) : false;
    const drawnGestures = new Set(), docEl = I.canvas.ownerDocument;
    for (const item of items) {
      if (opts.editing === item.id) continue;
      const mKind = mk?.kind(item);
      if (mKind && (opts.notesDeferred || !notesPolicy.visible({kind: mKind, id: item.id}))) continue;
      const box = st.scene.cache.boxes.get(item);
      if (!box || !boxesOverlap(box, viewport)) continue;
      const hot = itemHot(item, H, opts);
      if (mKind === "inkStroke" && item.ink?.brush === "highlighter" && item.ink.gesture) {
        const gId = item.ink.gesture;
        if (drawnGestures.has(gId)) continue;
        drawnGestures.add(gId);
        let gBox = box.slice();
        for (const it of doc.items) if (it.ink?.gesture === gId) {
          const b = st.scene.cache.boxes.get(it);
          if (b) { gBox[0] = Math.min(gBox[0], b[0]); gBox[1] = Math.min(gBox[1], b[1]); gBox[2] = Math.max(gBox[2], b[2]); gBox[3] = Math.max(gBox[3], b[3]); }
        }
        const entry = cardTexture(st, doc, "g:" + gId, hot, gBox, tier, dpr, gesture, [0.5, 0.5, 0.5, 0.5], (ctx, s) => {
          H.drawItem(ctx, item, doc, defs, s, {...opts, selected: null, selectedIds: EMPTY_SET, imageViewport: gBox, leaderDrawn: true, notesPolicy, notesDark, noteIndexes: new Map(), drawnGestures: new Set()}, false);
        }, docEl, budget);
        if (entry?.tex) drawQuad(st, entry.tex, entry.box, 1);
        continue;
      }
      const pad = mKind === "callout" || mKind === "sticky" ? [1.6, 3.6, 1.6, 1.8] : [0, 0, 0, 0];
      const itemOpts = {
        ...opts, selected: hot ? item.id : null, selectedIds: EMPTY_SET, noSelectionChrome: true,
        imageViewport: viewport, leaderDrawn: true,
        ...(mk ? {notesPolicy, notesDark, noteIndexes: new Map(), drawnGestures: new Set()} : null)
      };
      const entry = cardTexture(st, doc, item.id, hot, box, tier, dpr, gesture, pad, (ctx, s) => {
        H.drawItem(ctx, item, doc, defs, s, itemOpts, false);
      }, docEl, budget);
      if (entry?.tex) drawQuad(st, entry.tex, entry.box, 1);
    }
  }

  // ------------------------------------------------------------------ Option A overview headers & top 2D layer
  function drawOverviewHeaders(I, st, doc, defs, opts, H, cam) {
    const SCH = H.sch;
    if (!SCH?.isInfinite(doc) || opts.noOverviewHeaders || opts.pixelParity || opts.print || opts.static) return;
    const scale = cam[2], alpha = clamp01((OVERVIEW_HIGH - scale) / (OVERVIEW_HIGH - OVERVIEW_LOW));
    if (alpha <= 0.01) return;
    const clustersApi = SCH.ext?.("clusters");
    if (!clustersApi) return;
    const S = st.scene;
    if (S.clustersRev !== S.rev && !opts.transientGeometry) {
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
      ctx.strokeStyle = SCH.grid || "#e6e3dc"; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, bh - 1);
      ctx.fillStyle = SCH.wire || "#000080"; ctx.fillText(cl.name, x + 7, y + bh / 2 + 0.5, bw - 14);
    }
    ctx.restore();
  }
  function drawLabelAnchor(ctx, i, scale, emphasize, SCH) {
    ctx.save(); ctx.beginPath(); ctx.arc(i.x, i.y, (emphasize ? 4.1 : 2.5) / scale, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 3 / scale; ctx.stroke();
    ctx.strokeStyle = emphasize ? "#087d82" : (SCH?.wire || "#000080"); ctx.lineWidth = 1.4 / scale; ctx.stroke(); ctx.restore();
  }
  function drawTop2D(I, st, doc, defs, opts, H, cam, viewport) {
    const ctx = I.ctx, W = I.canvas.width, Ht = I.canvas.height, scale = cam[2], SCH = H.sch;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, Ht); ctx.restore();
    I.boardTransform();
    // Netlabel anchors (match 2D order: above label text, 4.1/scale when selected, never green on lit).
    const netLabels = I.query(doc, defs, viewport, i => i.kind === "netlabel" && H.visible(i, opts.hidden) && !opts.hide?.has(i) && opts.editing !== i.id, false, opts.project);
    for (const nl of netLabels) drawLabelAnchor(ctx, nl, scale, H.chosen(nl, opts) || nl === opts.ghost, SCH);
    // O(|selected| + |editing|) handles, selection boxes, grips and inline-edited item.
    const byId = st.scene.cache.byId, schBox = (b, gripsOnly = false) => SCH.selection(ctx, b, scale, gripsOnly);
    const obj = SCH.ext?.("objects"), mk = SCH.ext?.("markup"), proj = H.ownerProject(doc, opts.project);
    const selList = new Set(opts.selectedIds || []);
    if (opts.selected != null) selList.add(opts.selected);
    if (opts.editing != null) {
      const ed = byId?.get(opts.editing);
      if (ed && H.visible(ed, opts.hidden) && !opts.hide?.has(ed)) H.drawItem(ctx, ed, doc, defs, scale, {...opts, imageViewport: viewport}, false);
    }
    for (const id of selList) {
      if (id === opts.editing) continue;
      const raw = byId?.get(id);
      if (!raw || !H.visible(raw, opts.hidden) || opts.hide?.has(raw)) continue;
      const b = st.scene.cache.boxes.get(raw);
      if (!b || !boxesOverlap(b, viewport)) continue;
      const item = doc.schRestored && SCH ? SCH.displayItem(doc, raw) : raw;
      if (item.kind === "part") {
        const {item: pi, def} = H.resolvePart(item, doc, defs, proj), g = H.partGeom(def, "schematic", pi);
        schBox(WaffleCanvas.partBox(pi, g));
        for (const pin of g?.pins || []) if (!pin.hidden) SCH.grip(ctx, Waffle.world([pin.x, pin.y], pi), scale);
      } else if (item.kind === "wire") {
        for (const pt of item.points || []) SCH.grip(ctx, pt, scale);
      } else if (item.kind === "label" || item.kind === "netlabel") {
        schBox(SCH.labelBox(item, doc, undefined, proj, opts.titleBlockParameters));
      } else if (mk?.kind(item)) {
        if (mk.policy(doc, opts).hit({kind: mk.kind(item), id: item.id})) {
          const rg = obj?.grips?.(item) || []; schBox(mk.rect(item), rg.length > 0);
          for (const g of rg) SCH.grip(ctx, g.at, scale);
        }
      } else if (obj?.KINDS?.has(item.kind)) {
        const rg = obj.grips(item); schBox(obj.box(item), rg.length > 0);
        const pts = item.kind === "bus" || item.kind === "signalharness" ? (item.points || []) : [...obj.hotspots(item), ...rg.map(g => g.at)];
        for (const q of pts) SCH.grip(ctx, q, scale);
      }
    }
    // Option A overview headers sit beneath interactive tools, marquee, measure and Agent overlays.
    drawOverviewHeaders(I, st, doc, defs, opts, H, cam);
    I.paintTop(doc, defs, opts, null, false, false, undefined, null, null);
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
    st.scene = null; st.parked = new Map(); st.cardTex = new Map(); st.texLru = new Map();
    st.vp = {chrome: {tex: null, bytes: 0, key: "", contentKey: "", box: null}, pin: {tex: null, bytes: 0, key: "", contentKey: "", box: null}, label: {tex: null, bytes: 0, key: "", contentKey: "", box: null}};
    st.texBytes = 0; st.frameNum = 0; st.backingValid = false; st.needsTierSettle = false;
    st.lastTier = 0; st.gestureTier = 0; st.lastBaseKey = ""; st.budgetRaf = 0;
    st.stats.setupMs = now() - t;
  }
  function cancelPreparation(I) { preparing.get(I)?.cancel(); preparing.delete(I); }
  function cancelSettle(st) {
    if (st.idle) { clearTimeout(st.idle); st.idle = 0; }
    if (st.budgetRaf && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(st.budgetRaf); st.budgetRaf = 0; }
    st.needsTierSettle = false; st.gestureTier = 0;
  }
  const clearCardAndVpTextures = st => {
    for (const entry of [...(st.texLru?.values() || [])]) deleteTexEntry(st, entry);
    if (st.vp) { freeVpLayer(st, "chrome"); freeVpLayer(st, "pin"); freeVpLayer(st, "label"); }
  };
  function freeAllGlResources(st) {
    const gl = st.gl;
    if (gl) {
      freeScene(gl, st.scene); st.scene = null;
      for (const S of st.parked?.values() || []) freeScene(gl, S);
      st.parked?.clear();
      clearCardAndVpTextures(st);
      for (const p of Object.values(st.prog || {})) gl.deleteProgram(p.p);
      st.prog = null;
      if (st.empty) { gl.deleteVertexArray(st.empty); st.empty = null; }
    }
    shrinkScratches(st);
  }
  function hide(I, st = views.get(I)) {
    if (!st) return;
    cancelSettle(st); st.lastBaseKey = ""; shrinkScratches(st);
    if (!st.shown) return;
    st.canvas.style.display = "none";
    const otherGpu = [...(I.canvas?.parentNode?.querySelectorAll?.("canvas.atrium-gpu-board") || [])].some(el => el !== st.canvas && el.style.display !== "none");
    if (!otherGpu) I.canvas.style.position = st.position;
    st.shown = false;
  }
  function detachListeners(st) {
    if (!st.listeners || !st.canvas) return;
    st.canvas.removeEventListener?.("webglcontextlost", st.listeners.lost);
    st.canvas.removeEventListener?.("webglcontextrestored", st.listeners.restored);
    st.listeners = null;
  }
  function destroy(I) {
    cancelPreparation(I);
    const st = views.get(I); if (!st) return;
    views.delete(I); hide(I, st); detachListeners(st); freeAllGlResources(st);
    const gl = st.gl, c = st.canvas; st.gl = null; st.canvas = null;
    if (c) { c.remove(); WaffleCanvas.resizeBacking(c, 1, 1); }
    if (gl) { try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ } }
  }
  function listen(I, st) {
    detachListeners(st);
    const c = st.canvas;
    const onLost = e => {
      if (views.get(I) !== st || st.canvas !== c) return;
      e.preventDefault(); st.lost = true; st.losses++; hide(I, st);
      if (st.losses > MAX_LOSSES) { st.off = "the WebGL context was lost " + st.losses + " times"; freeAllGlResources(st); }
      I.surfacesLost?.(); G.WaffleCanvasFast?.invalidate?.(I);
      repaint(I);
    };
    const onRestored = () => {
      if (views.get(I) !== st || st.canvas !== c || st.off) return;
      st.lost = false; st.restoring = true;
      repaint(I);
    };
    st.listeners = {lost: onLost, restored: onRestored};
    c.addEventListener("webglcontextlost", onLost);
    c.addEventListener("webglcontextrestored", onRestored);
  }
  function replaceCanvas(I, st) {
    const old = st.canvas, oldGl = st.gl, docEl = old?.ownerDocument || I.canvas.ownerDocument || G.document;
    const made = glCanvas(docEl, st.powerPreference, st.strict);
    if (!made) throw Error("no WebGL2 context");
    detachListeners(st);
    old.replaceWith(made.canvas);
    WaffleCanvas.resizeBacking(old, 1, 1);
    st.canvas = made.canvas; st.gl = made.gl; st.shown = false; st.place = ""; st.lost = false;
    listen(I, st);
    try { oldGl?.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* silent: best-effort-cleanup */ }
  }
  function getState(I, choice) {
    let st = views.get(I);
    if (st) {
      if (st.lost || st.off) return null;
      if (st.restoring) {
        try { replaceCanvas(I, st); initGl(st); st.stats.restored++; }
        catch (e) { st.off = "restoring the WebGL context failed: " + (e?.message || e); freeAllGlResources(st); return null; /* silent: probe */ }
        st.restoring = false;
      }
      return st;
    }
    const docEl = I.canvas?.ownerDocument || G.document, host = I.canvas?.parentNode;
    if (!host || !I.canvas?.isConnected) return null;
    if (!docEl || typeof G.WebGL2RenderingContext !== "function") { fail("WebGL2 is not available"); return null; }
    for (const V of [...views.keys()]) if (!V.canvas?.isConnected) destroy(V);
    if (views.size >= MAX_VIEWS) return null;
    const strict = force !== true && choice?.mode !== "gpu", powerPreference = choice?.powerPreference || "low-power";
    const made = glCanvas(docEl, powerPreference, strict);
    if (!made) { fail("no hardware-accelerated WebGL2 context"); return null; }
    host.insertBefore(made.canvas, I.canvas);
    st = {gl: made.gl, canvas: made.canvas, powerPreference, strict, position: I.canvas.style.position,
      shown: false, place: "", lost: false, losses: 0, restoring: false, off: "", idle: 0, budgetRaf: 0, listeners: null,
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
      st.backingValid = false; st.lastBaseKey = "";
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
    let n = (st.texBytes || 0) + (st.canvas ? st.canvas.width * st.canvas.height * 4 : 0);
    if (st.vp) n += (st.vp.chrome.bytes || 0) + (st.vp.pin.bytes || 0) + (st.vp.label.bytes || 0);
    if (st.cardScratch) n += st.cardScratch.width * st.cardScratch.height * 4;
    if (st.vpScratch) n += st.vpScratch.width * st.vpScratch.height * 4;
    for (const S of [st.scene, ...(st.parked?.values() || [])]) if (S) for (const b of sceneBufs(S)) n += bufBytes(b);
    return n;
  }
  function scheduleTierSettle(I, st) {
    if (typeof setTimeout !== "function") return;
    if (st.idle) { clearTimeout(st.idle); st.idle = 0; }
    st.idle = setTimeout(() => {
      st.idle = 0; st.needsTierSettle = false; st.gestureTier = 0;
      if (st.shown && I.canvas?.isConnected && !I.canvas.inert && visible()) repaint(I, false);
    }, 140);
  }
  function scheduleBudgetMore(I, st) {
    if (st.budgetRaf || typeof requestAnimationFrame !== "function") return;
    st.budgetRaf = requestAnimationFrame(() => {
      st.budgetRaf = 0;
      if (st.shown && I.canvas?.isConnected && !I.canvas.inert && visible()) repaint(I, false);
    });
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
      const panes = WaffleNavHost.panes();
      if (panes && !panes.some(p => p.canvas === I.canvas && !p.covered && p.docId === doc.id)) return;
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
    const selRgb = rgba(SCH.select), S = st.scene, uid = docUid(doc);
    const chromeKey = uid + "|c|" + S.chromeRev + "|" + S.lookSig + (S.hasMarkup && opts.hide?.size ? "|hi" + [...opts.hide].map(h => h?.id || ("#" + objUid(h))).sort().join(",") : "");
    const pinKey = uid + "|p|" + S.pinRev + "|" + S.lookSig;
    const labelKey = uid + "|l|" + S.labelRev + "|" + S.lookSig;
    const contentKey = uid + "|" + S.rev + "|" + S.stateKey + "|" + S.lookSig;
    const cards = I.query(doc, defs, viewport, i => isCardItem(i, H) && H.visible(i, opts.hidden) && !opts.hide?.has(i), false, opts.project);
    const cardLevels = [[], [], [], [], [], []];
    for (const item of cards) cardLevels[H.drawingOrder(item)].push(item);
    const budget = gesture ? null : {t0: now(), more: false};
    st.drawCam = cam; st.drawW = W; st.drawH = Ht; st.needsTierSettle = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, Ht); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    let uploadBytes = 0;
    drawGridPass(st, doc, H, cam, W, Ht, opts);
    uploadBytes += drawVecBuf(st, S.backdropTri, cam, W, Ht, selRgb);
    uploadBytes += drawVecBuf(st, S.backdropSeg, cam, W, Ht, selRgb);
    const inf = SCH.isInfinite(doc), p = doc.schDrawing || doc.schRestored?.sheet, sheet = inf || !p ? SCH.sheetOf(doc) : null;
    const hasChrome = (sheet && sheet.titleBlock && sheet.titleBlock !== "none") ||
      (!inf && p?.border !== false && sheet?.border !== false && p?.zones !== false && sheet?.showZones !== false) ||
      (!inf && !!p?.frame?.some(s => s.kind === "text")) || (!opts.notesDeferred && S.hasMarkup);
    drawViewportLayer(I, st, "chrome", chromeKey, cam, W, Ht, gesture, 1, () => hasChrome, (ctx, s, vBox) => {
      const proj = H.ownerProject(doc, opts.project);
      SCH.pageChrome(ctx, doc, s, vBox, proj, inf ? H.drawingBounds(doc, defs, proj) : undefined, opts.titleBlockParameters);
      const mk = S.hasMarkup && !opts.notesDeferred ? SCH.ext?.("markup") : null;
      if (mk) mk.drawLeaders(ctx, doc, defs, {...opts, scale: s, noteIndexes: new Map(), notesPolicy: mk.policy(doc, opts), notesDark: mk.darkPaper(opts)}, vBox);
    });
    for (let lv = 0; lv <= 5; lv++) {
      if (lv === 0) drawCardsForLevel(I, st, cardLevels[0], doc, defs, opts, H, viewport, activeTier, dpr, gesture, budget);
      uploadBytes += drawVecBuf(st, S.levels[lv].tri, cam, W, Ht, selRgb);
      if (lv === 1) uploadBytes += drawVecBuf(st, S.wireBandSeg, cam, W, Ht, selRgb);
      uploadBytes += drawVecBuf(st, S.levels[lv].seg, cam, W, Ht, selRgb);
      uploadBytes += drawVecBuf(st, S.levels[lv].disc, cam, W, Ht, selRgb);
      if (lv === 3) {
        const pinAlpha = inf && !opts.pixelParity ? clamp01((scale - PIN_FADE_LOW) / (PIN_FADE_HIGH - PIN_FADE_LOW)) : 1;
        drawViewportLayer(I, st, "pin", pinKey, cam, W, Ht, gesture, pinAlpha,
          () => I.query(doc, defs, viewport, i => i.kind === "part" && H.visible(i, opts.hidden) && !opts.hide?.has(i), false, opts.project).length > 0,
          (ctx, s, vBox) => {
            const list = I.query(doc, defs, vBox, i => i.kind === "part" && H.visible(i, opts.hidden) && !opts.hide?.has(i) && opts.editing !== i.id, false, opts.project);
            for (const it of list) drawTextOnly(ctx, it, doc, defs, s, opts, H, true);
          });
      }
      if (lv === 4) {
        drawViewportLayer(I, st, "label", labelKey, cam, W, Ht, gesture, 1,
          () => I.query(doc, defs, viewport, i => hasText(i) && H.visible(i, opts.hidden) && !opts.hide?.has(i), false, opts.project).length > 0,
          (ctx, s, vBox) => {
            const list = I.query(doc, defs, vBox, i => hasText(i) && H.visible(i, opts.hidden) && !opts.hide?.has(i) && opts.editing !== i.id, false, opts.project);
            for (const it of list) drawTextOnly(ctx, it, doc, defs, s, opts, H, false);
          });
        drawCardsForLevel(I, st, cardLevels[4], doc, defs, opts, H, viewport, activeTier, dpr, gesture, budget);
      }
      if (lv === 5) drawCardsForLevel(I, st, cardLevels[5], doc, defs, opts, H, viewport, activeTier, dpr, gesture, budget);
    }
    gl.bindVertexArray(null);
    st.stats.frameUpload = uploadBytes;
    drawTop2D(I, st, doc, defs, opts, H, cam, viewport);
    const hasHeadroom = st.canvas.width !== W || st.canvas.height !== Ht;
    if ((gesture && st.needsTierSettle) || hasHeadroom) scheduleTierSettle(I, st);
    else if (!gesture) { cancelSettle(st); if (budget?.more) scheduleBudgetMore(I, st); }
    st.lastBaseKey = !gesture && !budget?.more && !hasHeadroom ? (contentKey + "|" + cam.join(",") + "|" + W + "x" + Ht) : "";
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
    for (const V of [...views.keys()]) if (V !== I && !V.canvas?.isConnected) destroy(V);
    for (const V of [...preparing.keys()]) if (V !== I && !V.canvas?.isConnected) cancelPreparation(V);
    const queued = preparing.get(I);
    if (queued && queued.doc !== doc) cancelPreparation(I);
    else if (queued?.wait && gesture) queued.wait.moved = now();
    if (!views.has(I) && !opts.noReuse) { queuePrepare(I, doc, defs, opts, choice); return false; }
    if (preparing.has(I)) cancelPreparation(I);
    const st = getState(I, choice);
    if (!st) { hide(I); return false; }
    try {
      const t0 = now(), cam = I.cam(), [, , , , width, height] = cam, w = I.canvas.width, h = I.canvas.height;
      if (!width || !height || w <= 0 || h <= 0) { hide(I, st); return false; }
      if (w > st.maxW || h > st.maxH || w * h * 4 > capBytes()) { hide(I, st); return false; }
      const moving = gesture === true;
      if (!place(I, st, width, height, moving)) { hide(I, st); return false; }
      const c = I.sync(doc, defs, opts.project);
      updateScene(st, c, defs, H, opts);
      updateStates(st, st.scene, doc, H, opts);
      const baseKey = docUid(doc) + "|" + st.scene.rev + "|" + st.scene.stateKey + "|" + st.scene.lookSig + "|" + cam.join(",") + "|" + w + "x" + h;
      if (!moving && opts.reuseBase && !opts.noReuse && st.shown && st.lastBaseKey === baseKey) {
        drawTop2D(I, st, doc, defs, opts, H, cam, H.artworkViewport());
        st.stats.frames++; st.stats.lastMs = now() - t0;
        return !st.gl.isContextLost();
      }
      const trimCap = dropAll => {
        if (bytesOf(st) <= capBytes()) return true;
        for (const [d, S] of [...st.parked]) { freeScene(st.gl, S); st.parked.delete(d); invalidateDocTextures(st, d); }
        enforceTexCap(st, Math.max(0, capBytes() - (bytesOf(st) - st.texBytes)));
        if (bytesOf(st) <= capBytes()) return true;
        if (dropAll) clearCardAndVpTextures(st);
        return bytesOf(st) <= capBytes();
      };
      st.frameNum++;
      if (!trimCap(true)) { hide(I, st); return false; }
      drawSchematicFrame(I, st, doc, defs, opts, moving, H, cam);
      if (!trimCap(false)) { clearCardAndVpTextures(st); hide(I, st); return false; }
      st.stats.frames++; if (moving) st.stats.gestureFrames++;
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
    if (!st || (!st.needsTierSettle && !st.idle && st.canvas?.width === I.canvas?.width && st.canvas?.height === I.canvas?.height)) return;
    cancelSettle(st);
    if (st.shown && I.canvas?.isConnected && !I.canvas.inert && visible()) repaint(I, false);
  }
  function refresh(preferenceChanged = false) {
    if (preferenceChanged) { failed = false; failReason = ""; }
    if (!visible()) return;
    if (!wanted()) {
      for (const I of [...preparing.keys()]) cancelPreparation(I);
      const explicit2D = force == null && decision()?.mode === "2d";
      for (const I of [...views.keys()]) explicit2D ? destroy(I) : hide(I);
    }
    repaint();
  }
  let shownVis = visible();
  WafflePower.onChange(s => {
    const v = s.visible && G.document?.visibilityState !== "hidden";
    if (v === shownVis) return;
    shownVis = v;
    if (shownVis) refresh();
    else { for (const I of [...preparing.keys()]) cancelPreparation(I); for (const st of views.values()) cancelSettle(st); }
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
    return {renderer: gpu ? "gpu" : "2d", reason: gpu ? "" : reason, device: d.device || "", mode: d.mode, forced: force, shown: !!st?.shown};
  }
  function stats(I, reset) {
    const st = I ? views.get(I) : views.values().next().value;
    if (!st) return null;
    const vpBytes = st.vp ? (st.vp.chrome.bytes || 0) + (st.vp.pin.bytes || 0) + (st.vp.label.bytes || 0) : 0;
    const out = {...st.stats, texBytes: st.texBytes, vpBytes, texCount: st.texLru.size, gpuBytes: bytesOf(st),
      backingBytes: st.canvas ? st.canvas.width * st.canvas.height * 4 : 0, parked: st.parked.size, lost: st.lost};
    if (reset) { st.stats.frames = 0; st.stats.gestureFrames = 0; st.stats.texUploads = 0; st.stats.texEvictions = 0; }
    return out;
  }
  function diagnosticState(I) {
    const st = views.get(I);
    const state = !visible() ? "paused" : failed ? "error" : st?.lost || st?.restoring ? "context-lost" :
      st?.off ? "disabled" : st?.shown ? "gpu" : "2d";
    return {state, contexts: views.size, warmupPending: preparing.size !== 0,
      losses: st?.losses ?? 0, activeBytes: st ? bytesOf(st) : 0, parkedScenes: st?.parked.size ?? 0};
  }
  function finish(I) {
    const st = I ? views.get(I) : views.values().next().value;
    if (st && !st.lost && st.shown && !st.gl?.isContextLost?.()) st.gl.readPixels(0, 0, 1, 1, st.gl.RGBA, st.gl.UNSIGNED_BYTE, new Uint8Array(4));
  }
  function composite(I) {
    const [V, st] = I ? [I, views.get(I)] : [...views].find(([, s]) => s.shown) || [...views][0] || [];
    if (!st || !st.shown || st.lost || st.gl?.isContextLost?.()) return null;
    const W = V.canvas.width, H = V.canvas.height;
    if (!(W > 0 && H > 0) || st.canvas.width < W || st.canvas.height < H) return null;
    const docEl = V.canvas.ownerDocument || G.document;
    const c = docEl.createElement("canvas"); c.width = W; c.height = H;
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
    if (st.scene && set.has(st.scene.doc)) { freeScene(st.gl, st.scene); st.scene = null; invalidateVpLayers(st); hide(I, st); }
    shrinkScratches(st);
  }
  function reset() {
    for (const I of [...preparing.keys()]) cancelPreparation(I);
    for (const I of [...views.keys()]) destroy(I);
  }
  return Object.freeze({
    render, hide, damage, pause, finishMove, refresh, status, stats, diagnosticState, finish, composite,
    loseContext, evictDocuments, reset, release: destroy,
    hasView: I => views.has(I), enabled: () => wanted(), failed: () => failed,
    enable(v) { failed = false; failReason = ""; force = v == null ? null : !!v; refresh(); },
    pickTier, overviewScale: OVERVIEW_HIGH, pinFadeScale: PIN_FADE_HIGH
  });
})();
WaffleCanvas.registerRenderer(WaffleCanvasGPUSchematic);
