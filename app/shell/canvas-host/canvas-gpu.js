"use strict";
// WaffleCanvasGPU: the WebGL2 board renderer of the editor's board views (lazy; docs/design/gpu-renderer.md).
// Preferences › Display › Renderer chooses it (canvas-gpu-pref.js decides: Automatic uses it where WebGL2 is
// hardware-backed). The 2D renderer in canvas.js stays the fallback and draws print, export, previews and
// thumbnails; any WebGL2 failure falls back to it.
//
//   Two canvases. A WebGL2 canvas sits under the 2D canvas (same size, pointer-events off). It draws the
//     workspace, the line grid, the board area and edge, the origin marker and board-shape handles, poured
//     copper (with live pour tile patches), tracks, free pads and vias (pad and via stacks, blind and buried
//     ring colours), custom pads, footprint pads and line art, pad captions, lettering (text objects,
//     footprint text, designator and value labels), keepouts, cutout guides, dimensions, filled graphics and
//     moving connection lines, all from retained geometry. Settled connection lines, selection controls,
//     Board Planning and tool previews use the transparent top canvas.
//   Geometry. Layer buffers retain track capsules, pad/via lands and drills, footprint shapes and
//     filled triangles. The camera uses uniforms. Zoomed frames skip groups of off-screen instances.
//     Pours use the same display rings and viewport priorities as 2D and take the exact area each
//     covers of a pixel, as Canvas does (areaFill). Live tile patches and the repour reveal fill through
//     the stencil.
//   Edits. The view reconciles the undo journal or its snapshots, then coalesces changes before paint.
//     Objects overwrite their original slots. Inserting geometry before existing objects or growing a
//     primitive reorders its affected buffer. Selection updates instance state.
//   Robustness. Lost contexts are restored on a fresh canvas and re-uploaded (the 2D path draws meanwhile); boards over the
//     GPU memory cap, too many views and any error fall back to 2D, with the reason in status().
globalThis.WaffleCanvasGPU = (() => {
  const G = globalThis, PCB = G.WafflePCBAppearance;
  const now = () => G.performance?.now?.() ?? Date.now();
  const rad = a => (a || 0) * Math.PI / 180;
  // GPU memory a view may use (instances, pours, the union texture), and how many views may hold a context.
  const CAP_MB = 768, MAX_VIEWS = 6, MAX_LOSSES = 4;
  const TRACK_CHORD_ERROR = .002; // mm of sagitta in GPU centerlines
  const POUR_ALTERNATE_BYTES = 16 * 1048576;
  const GESTURE_POUR_ERROR_PX = 4; // max chordal error (device px) kept during an active zoom gesture before upgrading
  // Fault injection for renderer tests (globalThis.__waffleGpuFault; reset() after setting it): each
  // name breaks one thing on purpose, so the pixel test can show it catches that kind of regression.
  const fault = n => G.__waffleGpuFault === n;
  let force = null, failed = false, failReason = "", mode = "journal", nextScene = 0;
  // Preparation without an idle interval: how long to wait for one, and how recent a gesture frame defers it.
  const START_WAIT_MS = 6000, START_GESTURE_MS = 300;
  const views = new Map(), preparing = new Map(), camSurfaces = new Set(), glCamCaches = new WeakMap();
  const docKey = doc => String(G.WafflePanel?.projectionOf?.(doc)?.root?.id || doc?.id || "");
  const gpuRanker = () => G.WaffleAdaptive?.sharedRanker?.("canvas-gpu-parked") || null;
  let camOverlayProvider = null;
  let appearanceVersion = 0;
  PCB.onChange?.(() => appearanceVersion++);
  const visible = () => G.WafflePower?.visible?.() ?? G.document?.visibilityState !== "hidden";
  const canPrepaintWide = I => I.canvas?.isConnected && !G.WafflePower?.efficient?.();
  const decision = (probe = false) => { try { return G.WaffleCanvasGPUPref?.decision?.(probe) || null; } catch { return null; } };
  const wanted = (choice = decision()) => !failed && (force ?? choice?.use === true);
  const repaint = (I, cameraChanged = false) => {
    if (!visible()) return;
    if (I?.repaint) I.repaint(cameraChanged);
    else G.WaffleNavHost?.redraw?.(true);
  };
  function cancelPreparation(I) {
    preparing.get(I)?.cancel();
    preparing.delete(I);
  }
  function cancelSettle(st) {
    if (st.idle) clearTimeout(st.idle);
    st.idle = 0; st.settling = false;
    cancelSlices(st, "settleJob");
  }
  function canDeferPourLODRedraw(I, doc) {
    const st = views.get(I);
    return !!st?.idle && st.shown && st.exact?.doc === doc && I.canvas.isConnected &&
      !st.lost && !st.restoring && !st.off && !st.over && !failed && visible();
  }
  function cancelSlices(st, name) {
    const job = st[name];
    if (!job) return;
    st[name] = null; job.cancel?.();
  }
  // The preference changed (canvas-gpu-pref.js calls this): hide every view the GPU no longer draws.
  function refresh(preferenceChanged = false) {
    if (preferenceChanged) { failed = false; failReason = ""; }
    if (!visible()) return;
    if (!wanted()) {
      for (const I of preparing.keys()) cancelPreparation(I);
      const explicit2D = force == null && decision()?.mode === "2d";
      for (const I of views.keys()) explicit2D ? destroy(I) : hide(I);
      for (const s of camSurfaces) explicit2D ? destroyCamSurfaceGl(s) : hideCamSurface(s);
    }
    repaint();
    for (const s of camSurfaces) s.onChange?.();
  }
  let shown = visible();
  G.WafflePower?.onChange?.(s => {
    if (s.visible && s.efficient) for (const st of views.values()) cancelWide(st);
    if (s.visible === shown) return;
    shown = s.visible;
    if (shown) refresh();
    else {
      for (const I of preparing.keys()) cancelPreparation(I);
      for (const st of views.values()) { cancelSettle(st); cancelWide(st); cancelDriverMemoryProbe(st); }
    }
  });

  // ------------------------------------------------------------------ colours
  const rgbCache = new Map();
  let parser = null;
  function rgb(c) {
    let v = rgbCache.get(c);
    if (v) return v;
    const s = String(c || "").trim();
    let m, r = 0, g = 0, b = 0;
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(s))) {
      let h = m[1]; if (h.length <= 4) h = [...h].map(x => x + x).join("");
      r = parseInt(h.slice(0, 2), 16) / 255; g = parseInt(h.slice(2, 4), 16) / 255; b = parseInt(h.slice(4, 6), 16) / 255;
    } else if ((m = /^rgba?\(([^)]+)\)$/i.exec(s))) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat); r = p[0] / 255; g = p[1] / 255; b = p[2] / 255;
    } else {
      try {
        parser ??= (typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : G.document.createElement("canvas")).getContext("2d");
        parser.fillStyle = "#000"; parser.fillStyle = s; const t = parser.fillStyle;
        if (t !== s && /^(#|rgb)/.test(t)) { v = rgb(t); rgbCache.set(c, v); return v; }
      } catch {}
    }
    v = [r, g, b];
    if (rgbCache.size > 512) rgbCache.clear();
    rgbCache.set(c, v);
    return v;
  }

  // The point inside each pixel (window pixels from its lower-left corner) that the pour area pass refers to. It
  // is off every simple fraction, so an edge of round coordinates does not pass exactly through it.
  const AREA_REF = [.3183, .2718];
  // ------------------------------------------------------------------ shaders
  const HEAD = "#version 300 es\nprecision highp float;\nprecision highp int;\n";
  // u_cam = (cx, cy, device px per mm, x sign), u_res = device size: world to clip space.
  const CLIP = "uniform vec4 u_cam;uniform vec2 u_res;uniform float u_scale;\n" +
    "vec4 clip(vec2 w){vec2 d=vec2(u_cam.w*(w.x-u_cam.x),w.y-u_cam.y)*u_cam.z+u_res*.5;return vec4(d.x/u_res.x*2.-1.,1.-d.y/u_res.y*2.,0.,1.);}\n";
  const KIND = "uniform vec4 u_kinds;float kindAlpha(float k){int i=int(k+.5);return i==1?u_kinds.y:i==2?u_kinds.z:i==3?u_kinds.w:u_kinds.x;}\n";
  // Vector text (TEXT_KIND + s in the kind slot) is drawn above s CSS px per mm, as canvas.js skips unreadable
  // lettering; a negated value marks the faint box that stands in for it at or below that scale.
  const TEXT_KIND = 16;
  // i_st = (state, net colour index): state -1 hidden, 0 normal, 1 selected or lit; index 0 = no net colour.
  function segmentShader(arcs = false) {
    return [HEAD + CLIP + `
layout(location=0) in vec4 i_seg; layout(location=1) in vec4 i_w; layout(location=2) in vec2 i_st;
uniform float u_minmul, u_tintmul;
out vec2 v_uv; flat out float v_len, v_hw, v_st, v_kind, v_butt, v_tint, v_axis;
${arcs ? "flat out vec4 v_arc;" : ""}
void main(){
  ${arcs ? `
  if(i_w.w<0.){
    vec2 n=vec2(cos(i_seg.z),sin(i_seg.z)), t=vec2(n.y,-n.x);
    float r=i_w.x, sh=sin(i_seg.w), h=sin(.5*i_seg.w), sag=2.*r*h*h;
    float mm=u_minmul*(i_st.y>.5?u_tintmul:1.);
    float hw=.5*max(i_w.y,mm/u_scale), e=hw+1.5/u_cam.z;
    float x=((gl_VertexID&1)==1?1.:-1.)*(r*sh+e), y=(gl_VertexID&2)==2?e:-sag-e;
    v_uv=vec2(x,y); v_len=r; v_hw=hw; v_st=i_st.x; v_kind=i_w.z; v_butt=-1.; v_tint=i_st.y;
    v_axis=cos(i_seg.w); v_arc=vec4(sh,sag,n);
    // Subtract the camera before adding the small arc offsets to the board point.
    vec2 d=(i_seg.xy-u_cam.xy)+t*x+n*y;
    d=vec2(d.x*u_cam.w,-d.y)*u_cam.z;
    gl_Position=i_st.x<-.5?vec4(2.,2.,2.,1.):vec4(d/u_res*2.,0.,1.); return;
  }
  v_arc=vec4(0.);` : ""}
  vec2 a=i_seg.xy, d=i_seg.zw-a; float len=length(d);
  vec2 t=len>0.?d/len:vec2(1.,0.), n=vec2(-t.y,t.x);
  float mm=u_minmul*(i_st.y>.5?u_tintmul:1.);
  float hw=.5*max(i_w.x,i_w.y*mm/u_scale), m=1.5/u_cam.z, e=hw+m;
  bool far=(gl_VertexID&1)==1; float side=(gl_VertexID&2)==2?1.:-1.;
  float along=i_w.w>.5?(far?len+m:-m):(far?len+e:-e);
  bool text=i_w.z>=${TEXT_KIND}.;
  v_uv=vec2(along,side*e); v_len=len; v_hw=hw; v_st=i_st.x; v_kind=text?0.:i_w.z; v_butt=i_w.w; v_tint=i_st.y;
  v_axis=max(abs(t.x),abs(t.y));
  gl_Position=i_st.x<-.5||text&&u_scale<=i_w.z-${TEXT_KIND}.?vec4(2.,2.,2.,1.):clip(a+t*along+n*side*e);
}`, HEAD + KIND + `
in vec2 v_uv; flat in float v_len, v_hw, v_st, v_kind, v_butt, v_tint, v_axis;
${arcs ? "flat in vec4 v_arc;" : ""}
uniform vec4 u_cam; uniform vec3 u_color, u_sel; uniform float u_alpha, u_onlyLit, u_tintOn; uniform sampler2D u_tints;
out vec4 o;
// Area of a pixel on one side of a line. Projecting the square onto the normal
// sums two uniform intervals, giving a flat centre and a quadratic tail.
float halfPlane(float x,float a,float b){
  float z=abs(x), edge=a+b;
  if(z>=edge)return x<0.?0.:1.;
  float t=edge-z;
  float tail=z<=a-b?.5-z/(2.*a):t*t/(8.*a*b);
  return x<0.?tail:1.-tail;
}
${arcs ? `
// The bounded sector includes the radial projection, or the closest round cap.
// Rationalizing length(q)-r avoids cancellation on shallow, large-radius arcs.
float arcCoverage(float px){
  float r=v_len, x=abs(v_uv.x);
  vec2 q=vec2(v_uv.x,v_uv.y+r);
  if(x*v_axis>q.y*v_arc.x) {
    return clamp(.5-(length(vec2(x-r*v_arc.x,v_uv.y+v_arc.y))-v_hw)/px,0.,1.);
  }
  float l=length(q), d=abs((x*x+v_uv.y*(2.*r+v_uv.y))/(l+r));
  if(v_kind==1.&&v_hw<=.50001*px&&l>0.){
    vec2 n=v_arc.zw, t=vec2(n.y,-n.x), normal=abs((q.y*n+q.x*t)/l);
    float a=.5*max(normal.x,normal.y), b=.5*min(normal.x,normal.y), w=v_hw/px;
    return halfPlane(w-d/px,a,b)-halfPlane(-w-d/px,a,b);
  }
  return clamp(.5-(d-v_hw)/px,0.,1.);
}` : ""}
void main(){
  if(u_onlyLit>.5&&v_st<.5)discard;
  float px=1./u_cam.z, c;
  ${arcs ? "if(v_butt<0.)c=arcCoverage(px); else" : ""}
  if(v_butt>.5){
    c=clamp(.5-max(-v_uv.x,v_uv.x-v_len)/px,0.,1.)*clamp(.5-(abs(v_uv.y)-v_hw)/px,0.,1.);
  }else if(v_kind==1.&&v_hw<=.50001*px&&v_uv.x>.75*px&&v_uv.x<v_len-.75*px){
    // At one device pixel use the area of the square between the track's
    // edges. The SDF ramp alone adds ink on the diagonals of narrow tracks.
    float a=.5*v_axis, b=.5*sqrt(max(0.,1.-v_axis*v_axis));
    float d=abs(v_uv.y)/px, w=v_hw/px;
    c=halfPlane(w-d,a,b)-halfPlane(-w-d,a,b);
  }else{
    float x=clamp(v_uv.x,0.,v_len);
    c=clamp(.5-(length(vec2(v_uv.x-x,v_uv.y))-v_hw)/px,0.,1.);
  }
  float a=c*u_alpha*kindAlpha(v_kind); if(a<=0.)discard;
  vec3 col=v_tint>.5&&u_tintOn>.5?texelFetch(u_tints,ivec2(int(v_tint+.5),0),0).rgb:u_color;
  o=vec4((v_st>.5&&u_onlyLit<.5?u_sel:col)*a,a);
}`];
  }
  const SRC = {
    seg: segmentShader(),
    // Blob: x, y, half w, half h | angle, shape, shape parameter, kind | drill radius, hole kind (1 via, 2 pad), hairline, npth.
    // Shapes: 0 ellipse, 1 rectangle, 2 rounded rectangle, 3 octagon, 4 ring, 5 hole only, 6 rectangle outline.
    // Shapes 7–9 are the capped, filled and backdrilled via marks, with a CSS-pixel minimum drill diameter.
    // Shape 10 is a slotted hole only: half w is half the slot's length along the blob's angle, the drill radius
    // its half width. npth also marks the hole edge of an unplated hole drawn on its own (shapes 5 and 10).
    blob: [HEAD + CLIP + `
layout(location=0) in vec4 i_a; layout(location=1) in vec4 i_b; layout(location=2) in vec4 i_c; layout(location=3) in vec2 i_st;
out vec2 v_p; flat out vec4 v_b; flat out vec4 v_c; flat out vec2 v_h; flat out float v_st;
void main(){
  vec2 s=vec2((gl_VertexID&1)==1?1.:-1.,(gl_VertexID&2)==2?1.:-1.);
  float m=1.5/u_cam.z+(i_c.w>.5?.4/u_scale:0.);
  float minR=(i_b.y<.5&&i_c.w<.5&&i_c.z>0.)?.5*i_c.z/u_scale:0.;
  vec2 h=max(max(i_a.zw,vec2(i_c.x)),vec2(minR))+m, lp=s*h; float ca=cos(i_b.x), sa=sin(i_b.x);
  v_p=lp; v_b=i_b; v_c=i_c; v_h=i_a.zw; v_st=i_st.x;
  gl_Position=i_st.x<-.5?vec4(2.,2.,2.,1.):clip(i_a.xy+vec2(lp.x*ca-lp.y*sa,lp.x*sa+lp.y*ca));
}`, HEAD + KIND + `
in vec2 v_p; flat in vec4 v_b; flat in vec4 v_c; flat in vec2 v_h; flat in float v_st;
uniform vec4 u_cam; uniform float u_scale, u_alpha, u_blind, u_viaOn; uniform vec3 u_color, u_via, u_sel, u_hole, u_padHole, u_drillEdge, u_holeA, u_holeB;
out vec4 o;
float box(vec2 p,vec2 r){vec2 q=abs(p)-r;return length(max(q,0.))+min(max(q.x,q.y),0.);}
float sdf(vec2 p,vec2 r,int shape,float k){
  if(shape==0){vec2 q=p/r;float L=length(q);float g=length(p/(r*r));return g<1e-9?-min(r.x,r.y):(L-1.)*L/g;}
  if(shape==2)return box(p,r-k)-k;
  if(shape==3)return max(box(p,r),(abs(p.x)+abs(p.y)-(r.x+r.y-k))*.70710678);
  if(shape==4)return abs(length(p)-k)-max(r.x-k,v_c.z*.45/u_scale);
  if(shape==6)return abs(box(p,r-k))-k;
  return box(p,r);
}
void main(){
  float px=1./u_cam.z; int shape=int(v_b.y+.5);
  if(shape>=7&&shape<=9){
    if(2.*v_h.x*u_scale<v_c.z)discard;
    vec3 ink=shape==7?vec3(181.,138.,76.)/255.:shape==8?vec3(110.,115.,122.)/255.:vec3(224.,108.,117.)/255.;
    float radius=v_h.x, distance=length(v_p)-radius;
    if(shape==9){
      float h=.5*max(v_b.z,v_c.y/u_scale);
      distance=abs(length(v_p)-max(0.,radius-h))-h;
    }
    float alpha=clamp(.5-distance/px,0.,1.)*u_alpha*kindAlpha(v_b.w);
    o=vec4(ink*alpha,alpha);return;
  }
  vec2 h=v_h;if(shape==0&&v_c.w<.5&&v_c.z>0.)h=max(h,vec2(.5*v_c.z/u_scale));
  float aL=v_c.w>.5||shape==5||shape==10?0.:clamp(.5-sdf(v_p,h,shape,v_b.z)/px,0.,1.);
  // Keep the coverage of native legacy silk dots, whose zero-width GPU edge
  // contributed only within the fill's antialias band.
  if(shape==0&&v_b.z>.5)aL+=(1.-aL)*clamp(.5-abs(length(v_p)-v_h.x)/px,0.,1.);
  // A via's ring takes the via ink (PCB.viaInk); a blind or buried one 8 px across splits it into its
  // span's two copper colours, the second on the local +y half (canvas.js drawPad).
  bool via=u_viaOn>.5&&v_b.w>1.5&&v_b.w<2.5;
  vec3 land=via?u_via:u_color;
  if(via&&u_blind>.5&&min(v_h.x,v_h.y)*2.*u_scale>=8.)land=mix(u_holeA,u_holeB,clamp(.5+v_p.y/px,0.,1.));
  vec4 c=vec4((v_st>.5?u_sel:land)*aL,aL);
  if(v_c.x>0.){
    // A slot is a capsule: the distance to its spine, a segment of length 2 (half w - drill radius).
    float r=shape==10?length(vec2(max(abs(v_p.x)-(v_h.x-v_c.x),0.),v_p.y)):length(v_p), aH=clamp(.5-(r-v_c.x)/px,0.,1.);
    vec3 hc=v_c.y>1.5?u_padHole:u_hole;
    c=vec4(hc*aH,aH)+c*(1.-aH);
    if(v_c.w>.5){float aE=clamp(.5-(abs(r-v_c.x)-.4/u_scale)/px,0.,1.);c=vec4(u_drillEdge*aE,aE)+c*(1.-aE);}
  }
  c*=u_alpha*kindAlpha(v_b.w); if(c.a<=0.)discard; o=c;
}`],
    tri: [HEAD + CLIP + `
layout(location=0) in vec4 a_p; layout(location=1) in vec2 a_st;
flat out float v_k, v_st, v_kind, v_fade;
void main(){
  float k=a_p.w, t=abs(k)-${TEXT_KIND}.; bool text=t>=0., box=text&&k<0.;
  v_k=a_p.z;v_kind=text?0.:k;v_st=a_st.x;v_fade=box?.4:1.;
  gl_Position=a_st.x<-.5||text&&(u_scale<=t)!=box?vec4(2.,2.,2.,1.):clip(a_p.xy);
}`, HEAD + KIND + `
flat in float v_k, v_st, v_kind, v_fade; uniform vec3 u_color, u_sel, u_board; uniform float u_alpha; out vec4 o;
void main(){float a=u_alpha*v_fade*kindAlpha(v_kind);o=vec4((v_k>.5?u_board:v_st>.5?u_sel:u_color)*a,a);}`],
    // A dashed guide line (a keep-out's boundary or spine, a footprint cutout's outline), as Canvas dashes it:
    // a, b | width (mm), least width (CSS px), the path's length before this segment (mm), dash (CSS px) |
    // gap (CSS px), alpha, 1 on a cutout guide (hidden with u_guides 0). Dashes have round ends.
    dash: [HEAD + CLIP + `
layout(location=0) in vec4 i_a; layout(location=1) in vec4 i_b; layout(location=2) in vec4 i_c; layout(location=3) in vec2 i_st;
uniform float u_guides;
out vec2 v_uv; flat out float v_len, v_hw, v_st; flat out vec4 v_dash;
void main(){
  vec2 a=i_a.xy, d=i_a.zw-a; float len=length(d);
  vec2 t=len>0.?d/len:vec2(1.,0.), n=vec2(-t.y,t.x);
  float hw=.5*max(i_b.x,i_b.y/u_scale), e=hw+1.5/u_cam.z;
  float along=(gl_VertexID&1)==1?len+e:-e, side=(gl_VertexID&2)==2?1.:-1.;
  v_uv=vec2(along,side*e); v_len=len; v_hw=hw; v_st=i_st.x;
  v_dash=vec4(i_b.w/u_scale,i_c.x/u_scale,i_b.z,i_c.y);
  gl_Position=i_st.x<-.5||i_c.z>.5&&u_guides<.5?vec4(2.,2.,2.,1.):clip(a+t*along+n*side*e);
}`, HEAD + `
in vec2 v_uv; flat in float v_len, v_hw, v_st; flat in vec4 v_dash;
uniform vec4 u_cam; uniform vec3 u_color, u_sel; uniform float u_alpha; out vec4 o;
void main(){
  float px=1./u_cam.z, x=clamp(v_uv.x,0.,v_len), period=v_dash.x+v_dash.y;
  float m=mod(v_dash.z+x,period);
  // Along the path to the nearest dash; past a path end, to that end.
  float gap=m<=v_dash.x?0.:min(m-v_dash.x,period-m);
  float c=clamp(.5-(length(vec2(gap+abs(v_uv.x-x),v_uv.y))-v_hw)/px,0.,1.);
  float a=c*u_alpha*v_dash.w; if(a<=0.)discard;
  o=vec4((v_st>.5?u_sel:u_color)*a,a);
}`],
    // A hatched keep-out area (WafflePCBDraw.drawKeepout): vertex | hatch coordinate (mm: x + y from the
    // area's box corner, in the shape's own axes) | the box's width plus height. One-pixel lines at 45 degrees,
    // 8 CSS px apart, or a 400th of the box where that is wider.
    hatch: [HEAD + CLIP + `
layout(location=0) in vec4 a_p; layout(location=1) in vec2 a_st;
out float v_c; flat out float v_st, v_extent;
void main(){v_c=a_p.z;v_extent=a_p.w;v_st=a_st.x;gl_Position=a_st.x<-.5?vec4(2.,2.,2.,1.):clip(a_p.xy);}`, HEAD + `
in float v_c; flat in float v_st, v_extent;
uniform vec4 u_cam; uniform float u_scale, u_alpha; uniform vec3 u_color, u_sel; out vec4 o;
void main(){
  float pitch=max(8./u_scale,v_extent/400.), px=1./u_cam.z;
  float d=abs(v_c-pitch*floor(v_c/pitch+.5))*.70710678;
  float a=clamp(.5-(d-.5/u_scale)/px,0.,1.)*u_alpha; if(a<=0.)discard;
  o=vec4((v_st>.5?u_sel:u_color)*a,a);
}`],
    // A pad caption's glyph, one cell of the distance-field atlas (glyphCell): pad centre, the cell's top-left
    // from it (mm, y down, never mirrored) | mm per atlas pixel, the scales it shows between, 1 on a via |
    // the cell's atlas origin, its covered mask. The caption stays upright and unmirrored on a flipped board, as
    // padText draws it.
    glyph: [HEAD + CLIP + `
layout(location=0) in vec4 i_a; layout(location=1) in vec4 i_b; layout(location=2) in vec4 i_c; layout(location=3) in vec2 i_st;
uniform vec2 u_cell, u_atlas; uniform float u_spread;
out vec2 v_uv; flat out float v_k, v_st, v_via;
void main(){
  vec2 c=vec2((gl_VertexID&1)==1?1.:0.,(gl_VertexID&2)==2?1.:0.), local=i_a.zw+c*u_cell*i_b.x;
  v_uv=(i_c.xy+c*u_cell)/u_atlas; v_k=2.*u_spread*i_b.x*u_cam.z; v_st=i_st.x; v_via=i_b.w;
  // i_c.z: 1 covered by later copper on the board as drawn, 2 on a flipped board (the caption mirrors), 3 on both.
  bool covered=u_cam.w>0.?mod(i_c.z,2.)>.5:i_c.z>1.5;
  bool hidden=i_st.x<-.5||u_scale<=i_b.y||u_scale>=i_b.z||covered;
  gl_Position=hidden?vec4(2.,2.,2.,1.):clip(i_a.xy+vec2(u_cam.w*local.x,local.y));
}`, HEAD + `
in vec2 v_uv; flat in float v_k, v_st, v_via; uniform sampler2D u_tex; uniform vec3 u_ink, u_inkLit, u_inkVia; uniform vec2 u_alpha; out vec4 o;
void main(){
  float a=clamp((texture(u_tex,v_uv).r-.5)*v_k+.5,0.,1.)*(v_via>.5?u_alpha.y:u_alpha.x); if(a<=0.)discard;
  o=vec4((v_st>.5?u_inkLit:v_via>.5?u_inkVia:u_ink)*a,a);
}`],
    fan: [HEAD + CLIP + `
layout(location=0) in vec2 a_p; void main(){gl_Position=clip(a_p);}`, HEAD + `
uniform vec4 u_rgba; out vec4 o; void main(){o=u_rgba;}`],
    // Exact area coverage of pours (areaFill), added up in a float texture. A pixel's covered fraction is the
    // winding at one reference point r inside it (red) plus a term for every contour edge that passes through
    // the pixel (green): the signed area that crossing the edge adds on the way from r along its column and
    // then along the row.
    // wind: the fan triangles of each ring add or subtract one where they cover r. u_shift (clip units) moves
    // the geometry so that the pixel's sample reads r. a_s is the side of the ring the fill lies on (ringSides),
    // so the sum is 1 inside the even-odd fill and 0 outside it whichever way a ring runs.
    // Neither shader has a flat varying: in WKWebView each vertex array drawn with one took about a megabyte of
    // GPU memory, 1.3 GB on a board with 800 pour regions. What a triangle or an edge quad shares is given to
    // every vertex alike, or varies linearly.
    wind: [HEAD + CLIP + `
layout(location=0) in vec2 a_p; layout(location=1) in float a_s; uniform vec2 u_shift; out float v_s;
void main(){gl_Position=clip(a_p);gl_Position.xy+=u_shift;v_s=-a_s*u_cam.w;}`, HEAD + `
in float v_s; out vec4 o; void main(){o=vec4(gl_FrontFacing?sign(v_s):-sign(v_s),0.,0.,0.);}`],
    // edge: the term of one edge (a to b in window pixels, the region's interior on its left when v_s is 1). The
    // fragment gets both endpoints measured from its own centre: these vary linearly over the quad, and stay
    // small beside a pixel where the window position of a far endpoint would have lost precision. An
    // edge that misses the pixel adds nothing, so only edge pixels are shaded. The rasteriser places an edge
    // within its sub-pixel step, so where an edge passes r closer than that (u_near) the winding in red may be
    // off by one: such a pixel is marked with 1/64 in red, which is exact beside the small whole number.
    edge: [HEAD + CLIP + `
layout(location=0) in vec2 i_a; layout(location=1) in vec2 i_b; layout(location=2) in float i_s;
uniform float u_near;
out vec2 v_a, v_b; out float v_s, v_near;
vec2 win(vec2 w){vec2 d=vec2(u_cam.w*(w.x-u_cam.x),w.y-u_cam.y)*u_cam.z+u_res*.5;return vec2(d.x,u_res.y-d.y);}
void main(){
  vec2 A=win(i_a), B=win(i_b), d=B-A; float len=length(d);
  vec2 t=len>0.?d/len:vec2(1.,0.), n=vec2(-t.y,t.x);
  // Every pixel the edge passes through has its centre within 0.71 px of it.
  vec2 off=t*((gl_VertexID&1)==1?len+1.5:-1.5)+n*((gl_VertexID&2)==2?1.5:-1.5), p=A+off;
  // A ring's direction is stored for the board's axes: the window flips y, and x on a flipped board.
  v_a=-off; v_b=d-off; v_s=-i_s*u_cam.w;
  // Far endpoints lose position in single precision.
  v_near=u_near+3e-7*max(max(abs(A.x),abs(A.y)),max(abs(B.x),abs(B.y)));
  gl_Position=i_s==0.?vec4(2.,2.,2.,1.):vec4(p/u_res*2.-1.,0.,1.);
}`, HEAD + `
in vec2 v_a, v_b; in float v_s, v_near; out vec4 o;
const vec2 R=vec2(${AREA_REF[0]},${AREA_REF[1]});
// The row term of one piece of the edge that stays on one side of r's column.
float piece(vec2 p,vec2 q){float m=.5*(p.x+q.x);return -(q.y-p.y)*(m>R.x?1.-m:-m);}
void main(){
  // From the pixel's lower-left corner: its centre is half a pixel in.
  vec2 a=v_a+.5, b=v_b+.5, d=b-a;
  // The part of the edge inside this pixel.
  float t0=0., t1=1.;
  if(abs(d.x)<1e-12){if(a.x<0.||a.x>1.)t1=-1.;}else{float u=-a.x/d.x,w=(1.-a.x)/d.x;t0=max(t0,min(u,w));t1=min(t1,max(u,w));}
  if(abs(d.y)<1e-12){if(a.y<0.||a.y>1.)t1=-1.;}else{float u=-a.y/d.y,w=(1.-a.y)/d.y;t0=max(t0,min(u,w));t1=min(t1,max(u,w));}
  float e=0.;
  if(t1>t0){
    vec2 q0=a+t0*d, q1=a+t1*d;
    if((q0.x-R.x)*(q1.x-R.x)<0.){vec2 qm=vec2(R.x,q0.y+(R.x-q0.x)/(q1.x-q0.x)*(q1.y-q0.y));e=piece(q0,qm)+piece(qm,q1);}
    else e=piece(q0,q1);
  }
  // The column term: the edge crosses r's column above or below r.
  if((a.x<=R.x)!=(b.x<=R.x)){float y=a.y+(R.x-a.x)/d.x*d.y;if(y>0.&&y<1.)e+=sign(d.x)*(y>R.y?1.-y:-y);}
  vec2 ar=R-a; float l2=dot(d,d), t=l2>0.?clamp(dot(ar,d)/l2,0.,1.):0.;
  o=vec4(length(ar-t*d)<v_near?.015625:0.,sign(v_s)*e,0.,0.);
}`],
    // area: the sum in the pours' ink. Regions that overlap add up to more than 1 and are covered once. In a
    // marked pixel the sum may be a whole number off, and a covered fraction lies between 0 and 1.
    area: [HEAD + `void main(){vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(p,0.,1.);}`, HEAD + `
uniform sampler2D u_tex; uniform vec4 u_rgba; out vec4 o;
void main(){
  vec2 t=texelFetch(u_tex,ivec2(gl_FragCoord.xy),0).rg; float q=t.r+.0078125, w=floor(q), e=w+t.g;
  if(q-w>.01&&(e<-.004||e>1.004))e=fract(e);
  e=clamp(e,0.,1.); if(e<=0.)discard; o=u_rgba*e;
}`],
    // A texture over the whole target: the union texture composited with an alpha.
    // u_xf = (k, tx, ty): the texture as drawn for an earlier camera, moved to this one (device px, top-left).
    // u_wrap: the texels addressed modulo the texture's size.
    // u_size: the view, u_tsize: the texture (a resizing pane composites textures drawn for its old size).
    copy: [HEAD + `void main(){vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(p,0.,1.);}`, HEAD + `
uniform sampler2D u_tex; uniform float u_alpha, u_straight, u_wrap; uniform vec3 u_xf; uniform vec2 u_size, u_tsize; uniform vec4 u_maskInk; out vec4 o;
void main(){
  vec2 d=vec2(gl_FragCoord.x,u_size.y-gl_FragCoord.y), s=(d-u_xf.yz)/u_xf.x, t=vec2(s.x/u_tsize.x,1.-s.y/u_tsize.y);
  vec4 c;
  if(u_wrap>.5){ivec2 z=ivec2(u_tsize),q=ivec2(mod(floor(s),u_tsize));c=texelFetch(u_tex,ivec2(q.x,z.y-1-q.y),0);}
  else{if(t.x<0.||t.y<0.||t.x>1.||t.y>1.)discard;c=texture(u_tex,t);}if(u_maskInk.a>.5)c.rgb=u_maskInk.rgb;if(u_straight>.5)c.rgb*=c.a;o=c*u_alpha;
}`],
    // One opaque, one-device-pixel quad per line, already rounded in Canvas coordinates.
    grid: [HEAD + `
layout(location=0) in vec3 i_line;
uniform vec2 u_res;
flat out int v_pass;
void main(){
  vec2 q=vec2(float(gl_VertexID&1),float((gl_VertexID>>1)&1));
  vec2 d=i_line.y>.5?vec2(i_line.x+q.x,q.y*u_res.y):vec2(q.x*u_res.x,i_line.x+q.y);
  gl_Position=vec4(d.x/u_res.x*2.-1.,1.-d.y/u_res.y*2.,0.,1.);
  v_pass=int(i_line.z);
}`, HEAD + `
flat in int v_pass;
uniform vec3 u_fine,u_coarse,u_fineOdd,u_coarseOdd;
out vec4 o;
void main(){o=vec4(v_pass==0?u_fineOdd:v_pass==1?u_coarseOdd:v_pass==2?u_fine:u_coarse,1.);}`],
    // Fullscreen CAM layer XOR diff composite (matched context + only-A + only-B).
    camDiff: [HEAD + `void main(){vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(p,0.,1.);}`, HEAD + `
uniform sampler2D u_texA, u_texB;
uniform vec3 u_colorMatch, u_colorA, u_colorB;
uniform float u_matchAlpha, u_diffAlpha;
uniform vec2 u_size;
out vec4 o;
void main(){
  vec2 uv=gl_FragCoord.xy/u_size;
  float a=texture(u_texA,uv).a, b=texture(u_texB,uv).a;
  float m=a*b*u_matchAlpha, oa=a*(1.-b)*u_diffAlpha, ob=b*(1.-a)*u_diffAlpha;
  vec4 c=vec4(u_colorMatch*m,m);
  c=vec4(u_colorA*oa,oa)+c*(1.-oa);
  c=vec4(u_colorB*ob,ob)+c*(1.-ob);
  if(c.a<=0.)discard;
  o=c;
}`]
  };
  function program(gl, [vs, fs]) {
    const p = gl.createProgram(), shaders = [];
    try {
      for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const shader = gl.createShader(type);
        shaders.push(shader);
        gl.shaderSource(shader, source); gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost())
          throw Error("GPU shader: " + gl.getShaderInfoLog(shader));
        gl.attachShader(p, shader);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw Error("GPU program: " + gl.getProgramInfoLog(p));
      const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
      for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return {p, u, frame: -1, offset: 0, width: 0, height: 0};
    } catch (error) {
      gl.deleteProgram(p);
      throw error;
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
    }
  }

  // ------------------------------------------------------------------ instance buffers
  // kind: "seg" (8 floats an instance), "blob" (12), "tri" (4 a vertex). own[slot] is the object the slot
  // draws (null: dead), net[slot] its net number, st[2 slot] its state and net colour index.
  // f holds the slots' values. A layer's buffer (geometry) lets them go once they are uploaded: the GPU's
  // buffer is then the one copy, staged holds the slots written since (at: slot -> its place in f), and
  // moved says where each slot stood on the GPU before its layer was put in order (-1: it is staged).
  // (A lost context has the scene built again.) arcs: the live slots whose segment is an arc.
  // tint: 1 items (tracks and polygons take net colours), 2 connection lines (all take them).
  const STRIDE = {seg: 8, blob: 12, tri: 4};
  const PAGE = 384; // multiple of three: triangle pages never split a primitive
  const EMPTY_F32 = new Float32Array(0), EMPTY_I16 = new Int16Array(0), EMPTY_I32 = new Int32Array(0), EMPTY_ARR = Object.freeze([]);
  const scratchVals = new Float32Array(12);
  function buffer(kind, tint = 0) {
    return {kind, tint, stride: STRIDE[kind], cap: 0, n: 0, dead: 0, f: EMPTY_F32, st: EMPTY_I16,
      own: [], net: EMPTY_I32, lo: Infinity, hi: -1, slo: 0, shi: -1, staged: null, moved: null, arcs: null, gl: null, gst: null, vao: null, glCap: 0};
  }
  function growBuffer(b, minCap) {
    let cap = b.cap || 64;
    while (cap < minCap) cap *= 2;
    const st = new Int16Array(cap * 2), nn = new Int32Array(cap);
    if (b.f) { const f = new Float32Array(cap * b.stride); if (b.n) f.set(b.f.subarray(0, b.n * b.stride)); b.f = f; }
    if (b.n) { st.set(b.st.subarray(0, b.n * 2)); nn.set(b.net.subarray(0, b.n)); }
    b.st = st; b.net = nn; b.own.length = cap; b.cap = cap;
  }
  function push(b, vals, owner, net) {
    if (b.n === b.cap) growBuffer(b, b.n + 1);
    return writeSlot(b, b.n++, vals, owner, net);
  }
  // After a build the doubling buffer can be almost half empty: keep one block of 64 slots for edits (as upload does).
  function trimBuffer(b) {
    if (!b.n) {
      if (!b.cap) return;
      if (b.f) b.f = EMPTY_F32;
      b.st = EMPTY_I16; b.net = EMPTY_I32; b.own = []; b.cap = 0;
      return;
    }
    const cap = Math.max(64, (Math.floor(b.n / 64) + 1) * 64);
    if (cap >= b.cap) return;
    if (b.f) b.f = b.f.slice(0, cap * b.stride);
    b.st = b.st.slice(0, cap * 2); b.net = b.net.slice(0, cap); b.own.length = cap; b.cap = cap;
  }
  function writeSlot(b, s, vals, owner, net) {
    if (b.kind === "seg" && vals) { if (vals[7] < 0) (b.arcs ??= new Set()).add(s); else b.arcs?.delete(s); }
    if (b.f) b.f.set(vals, s * b.stride); else if (vals) stage(b, s, vals);
    b.st[2 * s] = 0; b.st[2 * s + 1] = 0; b.own[s] = owner; b.net[s] = net;
    if (s < b.lo) b.lo = s; if (s > b.hi) b.hi = s; mark(b, s);
    if (b.pages) b.pages[Math.floor(s / PAGE)] = undefined;
    return s;
  }
  const noStage = () => ({at: new Map(), f: new Float32Array(0)});
  function stage(b, s, vals) {
    const q = b.staged, k = q.at.get(s) ?? q.at.size, end = (k + 1) * b.stride;
    if (end > q.f.length) { const f = new Float32Array(Math.max(16 * b.stride, 2 * q.f.length)); f.set(q.f); q.f = f; }
    q.at.set(s, k); q.f.set(vals, k * b.stride);
  }
  const stagedAt = (b, q, s) => { const k = q.at.get(s); return k === undefined ? null : q.f.subarray(k * b.stride, (k + 1) * b.stride); };
  // The state slots to upload (a range; the whole buffer is never re-sent for a few changed slots).
  function mark(b, s) { if (b.shi < b.slo) { b.slo = s; b.shi = s; } else { if (s < b.slo) b.slo = s; if (s > b.shi) b.shi = s; } }
  function clear(b) { b.arcs = null; b.n = 0; b.dead = 0; b.lo = Infinity; b.hi = -1; b.slo = 0; b.shi = -1; if (b.pages) b.pages.length = 0; }
  function pageBounds(b, first, boxes) {
    const box = [Infinity, Infinity, -Infinity, -Infinity], end = Math.min(first + PAGE, b.n);
    for (let s = first; s < end; s++) {
      const q = boxes.get(b.own[s]); if (!q) continue;
      box[0] = Math.min(box[0], q[0]); box[1] = Math.min(box[1], q[1]);
      box[2] = Math.max(box[2], q[2]); box[3] = Math.max(box[3], q[3]);
    }
    return box;
  }
  // Instanced WebGL2 draws start at slot zero. Moving the attribute offsets selects a contiguous
  // group of retained instances without uploading or copying them when the camera moves.
  function drawSlots(gl, b, first, count) {
    if (b.kind === "tri") { gl.drawArrays(gl.TRIANGLES, first, count); return; }
    if ((b.first || 0) !== first) {
      const attrs = b.kind === "seg" ? 2 : 3;
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gl);
      for (let a = 0; a < attrs; a++) gl.vertexAttribPointer(a, 4, gl.FLOAT, false, b.stride * 4, (first * b.stride + 4 * a) * 4);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gst); gl.vertexAttribPointer(attrs, 2, gl.SHORT, false, 4, first * 4);
      b.first = first;
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
  }
  function upload(st, b) {
    const gl = st.gl;
    if (!b.gl) {
      b.gl = gl.createBuffer(); b.gst = gl.createBuffer(); b.vao = gl.createVertexArray();
      gl.bindVertexArray(b.vao); gl.bindBuffer(gl.ARRAY_BUFFER, b.gl);
      const at = (loc, size, off, div) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, b.stride * 4, off * 4); gl.vertexAttribDivisor(loc, div); };
      if (b.kind === "seg") { at(0, 4, 0, 1); at(1, 4, 4, 1); }
      else if (b.kind === "blob") { at(0, 4, 0, 1); at(1, 4, 4, 1); at(2, 4, 8, 1); }
      else at(0, 4, 0, 0);
      const loc = b.kind === "seg" ? 2 : b.kind === "blob" ? 3 : 1;
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gst); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.SHORT, false, 4, 0); gl.vertexAttribDivisor(loc, b.kind === "tri" ? 0 : 1);
      gl.bindVertexArray(null);
    }
    let bytes = 0;
    if (!b.f) bytes += uploadStaged(st, b);
    else if (b.glCap < b.n) {
      st.checkMemory = true;
      // At open, the CPU's doubling buffer can be almost half empty. Leave a small
      // block for edits on the GPU, then use geometric growth if the mesh expands.
      const cap = b.glCap ? b.cap : Math.min(b.cap, (Math.floor(b.n / 64) + 1) * 64);
      const values = b.f.subarray(0, cap * b.stride), states = b.st.subarray(0, cap * 2);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gl); gl.bufferData(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gst); gl.bufferData(gl.ARRAY_BUFFER, states, gl.DYNAMIC_DRAW);
      b.glCap = cap; bytes += values.byteLength + states.byteLength;
    } else {
      const hi = Math.min(b.hi, b.n - 1);
      if (hi >= b.lo) {
        gl.bindBuffer(gl.ARRAY_BUFFER, b.gl);
        gl.bufferSubData(gl.ARRAY_BUFFER, b.lo * b.stride * 4, b.f, b.lo * b.stride, (hi - b.lo + 1) * b.stride);
        bytes += (hi - b.lo + 1) * b.stride * 4;
      }
      bytes += uploadStates(gl, b);
    }
    b.lo = Infinity; b.hi = -1; b.slo = 0; b.shi = -1;
    if (b.geometry && b.f) { b.f = null; b.staged = noStage(); }
    return bytes;
  }
  function uploadStates(gl, b) {
    const s1 = Math.min(b.shi, b.n - 1), n = s1 - b.slo + 1;
    if (n <= 0) return 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, b.gst); gl.bufferSubData(gl.ARRAY_BUFFER, b.slo * 4, b.st, b.slo * 2, n * 2);
    return n * 4;
  }
  // The changes of a buffer whose values are on the GPU alone: the slots kept go to their new places (or
  // into a larger buffer) by copies there, and only the slots written since are sent.
  function uploadStaged(st, b) {
    const gl = st.gl, width = b.stride * 4;
    let bytes = 0;
    if (b.moved || b.glCap < b.n) {
      const kept = gl.createBuffer(), held = b.glCap * width, from = b.moved;
      gl.bindBuffer(gl.COPY_READ_BUFFER, b.gl); gl.bindBuffer(gl.COPY_WRITE_BUFFER, kept);
      gl.bufferData(gl.COPY_WRITE_BUFFER, held, gl.STREAM_COPY);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, held);
      if (b.glCap < b.n) {
        st.checkMemory = true; b.glCap = b.cap;
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, b.gl); gl.bufferData(gl.COPY_WRITE_BUFFER, b.cap * width, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, b.gst); gl.bufferData(gl.ARRAY_BUFFER, b.st, gl.DYNAMIC_DRAW);
        bytes += b.st.byteLength;
      }
      gl.bindBuffer(gl.COPY_READ_BUFFER, kept); gl.bindBuffer(gl.COPY_WRITE_BUFFER, b.gl);
      if (!from) gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, held);
      else for (let s = 0, e; s < from.length; s = e) {
        for (e = s + 1; e < from.length && from[s] >= 0 && from[e] === from[s] + e - s;) e++;
        if (from[s] >= 0) gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, from[s] * width, s * width, (e - s) * width);
      }
      gl.bindBuffer(gl.COPY_READ_BUFFER, null); gl.bindBuffer(gl.COPY_WRITE_BUFFER, null); gl.deleteBuffer(kept);
      b.moved = null;
    }
    if (b.staged.at.size) {
      const q = b.staged, slots = Int32Array.from(q.at.keys()).sort();
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gl);
      for (let k = 0, e; k < slots.length; k = e) {
        for (e = k + 1; e < slots.length && slots[e] === slots[k] + e - k;) e++;
        const run = new Float32Array((e - k) * b.stride);
        for (let j = k; j < e; j++) run.set(stagedAt(b, q, slots[j]), (j - k) * b.stride);
        gl.bufferSubData(gl.ARRAY_BUFFER, slots[k] * width, run); bytes += run.byteLength;
      }
      b.staged = noStage();
    }
    return bytes + uploadStates(gl, b);
  }
  function free(gl, b) { if (b.gl) { gl.deleteBuffer(b.gl); gl.deleteBuffer(b.gst); gl.deleteVertexArray(b.vao); b.gl = null; b.glCap = 0; } }

  // ------------------------------------------------------------------ caption glyphs
  // Pad captions use the system monospace font, whose outlines Canvas does not expose. Each glyph is painted
  // once, large, and stored as a signed distance to its outline, so one atlas texture draws it sharp at any
  // size. The atlas is shared by every view. Cells keep their place as it grows.
  const CAPTION = {em: 48, w: 64, h: 80, base: 58, spread: 8, sample: 3, columns: 16, rows: 64};
  const glyphAtlas = {cells: new Map(), ascii500: new Array(128), ascii600: new Array(128), data: null, width: CAPTION.columns * CAPTION.w, height: 0, version: 0, failed: false, ctx: null};
  // Exact 1D squared distance transform of one row (f[off..off+len-1]), sampling every `step` pixels starting at `mid`.
  // Columns with f >= 1e19 (unreachable within the glyph box) can never beat a finite parabola and are skipped.
  function rowDistanceSquared(f, off, len, out, outLen, step, mid, at, cut) {
    let k = -1;
    for (let q = 0; q < len; q++) {
      const fv = f[off + q];
      if (fv >= 1e19) continue;
      const fq = fv + q * q;
      if (k < 0) { k = 0; at[0] = q; cut[0] = -1e20; cut[1] = 1e20; continue; }
      let v = at[k], s = (fq - (f[off + v] + v * v)) / (2 * q - 2 * v);
      while (s <= cut[k]) { v = at[--k]; s = (fq - (f[off + v] + v * v)) / (2 * q - 2 * v); }
      at[++k] = q; cut[k] = s; cut[k + 1] = 1e20;
    }
    if (k < 0) { out.fill(1e20); return; }
    k = 0;
    for (let sx = 0, q = mid; sx < outLen; sx++, q += step) {
      while (cut[k + 1] < q) k++;
      const v = at[k], d = q - v;
      out[sx] = d * d + f[off + v];
    }
  }
  // Exact signed distance field sampled at (sx * sample + mid, sy * sample + mid) into atlas cell (u, v).
  // Pass 0 scans pixels sequentially in row-major order to compute binary column distances at the C.h sampled rows;
  // Pass 1 runs the 1D parabola envelope only on those C.h rows (skipping constant rows and infinite columns).
  function writeGlyphSDF(pixels, C, data, atlasWidth, u, v) {
    const S = C.sample, W = C.w * S, H = C.h * S, mid = (S - 1) >> 1, INF = H + 1;
    const dInk = new Int32Array(W).fill(INF), dGap = new Int32Array(W).fill(INF);
    const inkRows = new Float64Array(C.h * W), gapRows = new Float64Array(C.h * W);
    for (let y = 0, sy = 0, nextY = mid; y < H; y++) {
      for (let x = 0, p = y * W * 4 + 3; x < W; x++, p += 4) {
        if (pixels[p] >= 128) { dInk[x] = 0; dGap[x]++; }
        else { dInk[x]++; dGap[x] = 0; }
      }
      if (y === nextY) {
        const off = sy * W;
        for (let x = 0; x < W; x++) { inkRows[off + x] = dInk[x]; gapRows[off + x] = dGap[x]; }
        sy++; nextY += S;
      }
    }
    dInk.fill(INF); dGap.fill(INF);
    for (let y = H - 1, sy = C.h - 1, nextY = sy * S + mid; y >= 0; y--) {
      for (let x = 0, p = y * W * 4 + 3; x < W; x++, p += 4) {
        if (pixels[p] >= 128) { dInk[x] = 0; dGap[x]++; }
        else { dInk[x]++; dGap[x] = 0; }
      }
      if (y === nextY) {
        const off = sy * W;
        for (let x = 0; x < W; x++) {
          const di = dInk[x] < inkRows[off + x] ? dInk[x] : inkRows[off + x];
          const dg = dGap[x] < gapRows[off + x] ? dGap[x] : gapRows[off + x];
          inkRows[off + x] = di >= INF ? 1e20 : di * di;
          gapRows[off + x] = dg >= INF ? 1e20 : dg * dg;
        }
        sy--; nextY -= S;
      }
    }
    const at = new Int32Array(W), cut = new Float64Array(W + 1);
    const outInk = new Float64Array(C.w), outGap = new Float64Array(C.w);
    const scale = 255 / (2 * C.spread * S);
    for (let sy = 0; sy < C.h; sy++) {
      const off = sy * W;
      let inkConst = inkRows[off], gapConst = gapRows[off], inkSame = true, gapSame = true;
      for (let x = 1; x < W; x++) {
        if (inkRows[off + x] !== inkConst) inkSame = false;
        if (gapRows[off + x] !== gapConst) gapSame = false;
        if (!inkSame && !gapSame) break;
      }
      if (inkSame) outInk.fill(inkConst);
      else rowDistanceSquared(inkRows, off, W, outInk, C.w, S, mid, at, cut);
      if (gapSame) outGap.fill(gapConst);
      else rowDistanceSquared(gapRows, off, W, outGap, C.w, S, mid, at, cut);
      const dst = (v + sy) * atlasWidth + u;
      for (let sx = 0; sx < C.w; sx++) {
        const d = Math.sqrt(outInk[sx]) - Math.sqrt(outGap[sx]);
        const val = Math.round(127.5 - d * scale);
        data[dst + sx] = val <= 0 ? 0 : val >= 255 ? 255 : val;
      }
    }
  }
  // The atlas cell of one character at a font weight, made on first use: {u, v} its origin in atlas pixels and
  // adv its advance in ems. Null where the page cannot rasterize text (then captions stay with the 2D engine).
  function glyphCell(weight, ch) {
    const A = glyphAtlas, code = ch.length === 1 ? ch.charCodeAt(0) : -1;
    if (code >= 0 && code < 128) {
      const fast = weight === 600 ? A.ascii600[code] : weight === 500 ? A.ascii500[code] : undefined;
      if (fast) return fast;
    }
    const C = CAPTION, key = weight + ch, known = A.cells.get(key);
    if (known || A.failed) return known || null;
    try {
      const n = A.cells.size;
      if (n >= C.columns * C.rows) return A.cells.get(weight + "?") || A.cells.get("600?") || null;
      const W = C.w * C.sample, H = C.h * C.sample;
      if (!A.ctx) {
        const canvas = G.document.createElement("canvas"); canvas.width = W; canvas.height = H;
        A.ctx = canvas.getContext("2d", {willReadFrequently: true});
      }
      const g = A.ctx, font = G.WaffleCanvas.monoFont;
      if (!font) throw Error("no caption font");
      g.clearRect(0, 0, W, H); g.font = weight + " " + C.em * C.sample + "px " + font;
      g.textAlign = "center"; g.textBaseline = "alphabetic"; g.fillStyle = "#fff";
      g.fillText(ch, W / 2, C.base * C.sample);
      const adv = g.measureText(ch).width / (C.em * C.sample), pixels = g.getImageData(0, 0, W, H).data;
      if (!(adv >= 0) || !Number.isFinite(adv) || pixels?.length !== W * H * 4) throw Error("no caption raster");
      const row = Math.floor(n / C.columns), u = n % C.columns * C.w, v = row * C.h;
      if ((row + 1) * C.h > A.height) {
        const height = Math.max(4, Math.ceil((row + 1) / 4) * 4) * C.h, data = new Uint8Array(A.width * height);
        if (A.data) data.set(A.data);
        A.data = data; A.height = height;
      }
      writeGlyphSDF(pixels, C, A.data, A.width, u, v);
      const cell = {u, v, adv};
      A.cells.set(key, cell); A.version++;
      if (code >= 0 && code < 128) {
        if (weight === 600) A.ascii600[code] = cell;
        else if (weight === 500) A.ascii500[code] = cell;
      }
      return cell;
    } catch { A.failed = true; return null; }
  }
  function glyphTexture(st) {
    const A = glyphAtlas, gl = st.gl;
    if (!A.data) return null;
    let T = st.glyphs;
    if (!T || T.version !== A.version) {
      if (!T) st.glyphs = T = {tex: gl.createTexture(), version: -1, bytes: 0};
      gl.bindTexture(gl.TEXTURE_2D, T.tex); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, A.width, A.height, 0, gl.RED, gl.UNSIGNED_BYTE, A.data);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      // Small captions sample a reduced level, which keeps neighbouring strokes apart.
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const bytes = Math.ceil(A.width * A.height * 4 / 3);
      if (bytes !== T.bytes) st.checkMemory = true;
      T.version = A.version; T.w = A.width; T.h = A.height; T.bytes = bytes;
    }
    return T;
  }
  // One pad's caption emitted directly as glyph instances into `capBuf`, with canvas.js padText's two layouts
  // and the scales (CSS px per mm) each shows between: net over number once both reach 6 px, else one line from
  // 5 px, and nothing until the land is over PCB.padCaptionMinPx. Returns false if a glyph cannot be rasterized.
  const captionCells = [];
  function emitCaptionLine(E, b, atX, atY, netId, text, weight, size, baseline, lo, hi, via, covered) {
    const C = CAPTION, A = glyphAtlas, fast = weight === 600 ? A.ascii600 : weight === 500 ? A.ascii500 : null;
    captionCells.length = 0;
    let width = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      let cell;
      if (fast && code < 128) cell = fast[code] || glyphCell(weight, text[i]);
      else {
        const cp = text.codePointAt(i);
        const ch = cp > 0xffff ? text.slice(i, i + 2) : text[i];
        if (cp > 0xffff) i++;
        cell = glyphCell(weight, ch);
      }
      if (!cell) return false;
      captionCells.push(cell);
      width += cell.adv;
    }
    const k = size / C.em, halfW = C.w * .5 * k, baseY = baseline - C.base * k, count = captionCells.length;
    let x = -width * size * .5;
    if (!E.previous && b.f && count) {
      const first = reserveRun(E, b, count), f = b.f, own = b.own, nets = b.net, st = b.st, item = E.item;
      for (let i = 0, s = first, o = first * 12; i < count; i++, s++, o += 12) {
        const cell = captionCells[i], advSize = cell.adv * size;
        const mask = covered ? covered(x, baseline - .78 * size, x + advSize, baseline + .2 * size) : 0;
        f[o] = atX; f[o + 1] = atY; f[o + 2] = x + advSize * .5 - halfW; f[o + 3] = baseY;
        f[o + 4] = k; f[o + 5] = lo; f[o + 6] = hi; f[o + 7] = via;
        f[o + 8] = cell.u; f[o + 9] = cell.v; f[o + 10] = mask; f[o + 11] = 0;
        st[2 * s] = 0; st[2 * s + 1] = 0; own[s] = item; nets[s] = netId;
        x += advSize;
      }
      return true;
    }
    for (let i = 0; i < count; i++) {
      const cell = captionCells[i], advSize = cell.adv * size;
      const mask = covered ? covered(x, baseline - .78 * size, x + advSize, baseline + .2 * size) : 0;
      putBlob(E, b, atX, atY, x + advSize * .5 - halfW, baseY, k, lo, hi, via, cell.u, cell.v, mask, 0, netId);
      x += advSize;
    }
    return true;
  }
  function emitCaptionGlyphs(E, b, p, parent, g, netId, nets, covered, placed) {
    if (g.holeOnly || !(g.min > 0)) return true;
    const number = parent ? String(p.number ?? "") : "", net = nets ? String(PCB.padNet(p, parent) || "") : "";
    if (!number && !(net && (!(g.drill > 0) || !parent && p.kind === "via"))) return true;
    const {at, angle} = placed || G.WaffleResolvedLand.place(g, parent);
    const quarter = Math.abs(Math.round(angle / 90)) % 2 === 1;
    const sw = quarter ? g.h : g.w, sh = quarter ? g.w : g.h, hole = p.drill > 0, c = .74;
    const via = !parent && p.kind === "via" ? 1 : 0, from = PCB.padCaptionMinPx / g.min, always = 1e30;
    const atX = at[0], atY = at[1];
    let pair = always;
    if (net && number && !hole) {
      const ns = Math.min(sh * .24, sw * .85 / (.62 * net.length + .3));
      const us = Math.min(sh * .22, sw * .85 / (.62 * number.length + .3));
      const half = ((ns + us) * c + .22 * Math.max(ns, us)) * .5;
      if (ns > 0 && us > 0) {
        pair = Math.max(from, 6 * (1 - 1e-6) / Math.min(ns, us));
        if (!emitCaptionLine(E, b, atX, atY, netId, net, 500, ns, ns * c - half, pair, always, via, covered) ||
            !emitCaptionLine(E, b, atX, atY, netId, number, 600, us, half, pair, always, via, covered)) return false;
      }
    }
    const text = number || (hole && (parent || p.kind !== "via") ? "" : net);
    const size = text ? Math.min(sh * .45, sw * .85 / (.62 * text.length + .3)) : 0;
    if (size > 0) {
      const lo = Math.max(from, 5 * (1 - 1e-6) / size);
      if (lo < pair && !emitCaptionLine(E, b, atX, atY, netId, text, 600, size, size * c * .5, lo, pair, via, covered)) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ scene: objects to instances
  const ITEMS = ["tri", "seg", "blob", "viaMarks"], PARTS = ["ptri", "pseg", "pblob"];
  // Vector text (text objects, footprint text, designator and value labels), drawn after its layer's other geometry.
  const TEXT = ["xtri", "xseg"];
  // Pad captions (number and net name), drawn after the layer's lands and under its lettering.
  const CAPTIONS = ["cap"];
  // Keep-out and cutout guides: hatched areas, translucent bands, dashed lines.
  const GUIDES = ["kfill", "kband", "kdash"];
  const displayUnits = () => { try { return G.WaffleNavHost?.units?.() === "mil" ? "mil" : "mm"; } catch { return "mm"; } };
  // Whether pad captions show net names (opts.netNames), for the scene being built or updated.
  let captionNets = true;
  // Objects canvas.js lays out with its text and drawing modules (text, keepouts, dimensions): retained once
  // those have loaded.
  const twoD = i => i.kind === "label" || i.kind === "netlabel" || i.kind === "part" || i.dimension || (i.keepout === true && i.points);
  const marked = i => i.kind === "via" && (i.ipc4761 || i.backdrill);
  const {boardLayer}=WaffleLayers, {layerRank}=PCB;
  const EDGE = Object.freeze({id: null});
  function stacked(p) { return PCB.hasPadRows(p) || p.kind === "via" && !!p.stackMode && p.stackMode !== "simple"; }
  const committedGeometry = c => mode === "journal" ? (c.panel ? c.panel.geometry : G.WaffleNavHost?.boardGeometry?.(c.doc)) : null;
  const sourceOwner = (c,id) => c.panel?.records.get(id)?.owner ||
    {documentId:c.panel?.root.id??c.doc.id,instancePath:[],kind:"item",id};
  const projectedId = (c,owner) => c.panel ? G.WafflePanel.projectedItem(c.panel,owner) :
    owner.kind==="item" && owner.documentId===c.doc.id && !owner.instancePath.length ? owner.id : undefined;
  // Lettering depends on modules that can load after the first scene.
  const textModules = () => [G.WafflePCBText, G.WafflePCBTextRich, G.WaffleDesignators, G.WafflePCBDraw];
  // Keep-outs, cutouts and dimensions are retained geometry once WafflePCBDraw, which defines their look, has loaded.
  const retainGuides = () => !!G.WafflePCBDraw;
  // Lettering, keep-outs and dimensions are laid out by modules that load on demand. While a board has objects
  // waiting for one, the 2D renderer keeps the view: nothing here stands in for them.
  let moduleRequest = null;
  function awaitingModules(I, S) {
    if (!S?.unretained?.size) return false;
    const lazy = G.WaffleLazy, names = ["WafflePCBText", "WafflePCBDraw"].filter(name => !G[name]);
    if (!lazy?.need || !names.length) return false;
    moduleRequest ||= lazy.need(names).then(() => { moduleRequest = null; refresh(); }, error => {
      moduleRequest = null; failed = true; failReason = "the board's text and drawing modules did not load: " + (error?.message || error);
      refresh();
    });
    return true;
  }
  // A dimension's lines, arrowheads and value (WafflePCBDraw.drawDimension) as lettering rows. A value with no
  // stroke glyphs is left out.
  function dimensionLettering(i) {
    const g = G.WafflePCBDraw.dimensionGeometry(i, {units: displayUnits()}), layer = boardLayer(i), width = i.width || .1;
    const rows = [{layer, net: "", minScale: 0, strokes: g.lines.map(points => ({points, width, minPx: 1})), regions: g.arrows}];
    if (g.text) {
      const size = g.text.size, strokes = G.WafflePCBText?.strokeText?.(g.text.label, g.text.at, g.text.angle, size, "center")?.strokes;
      // Shown above 2.5 px tall.
      if (strokes?.length) rows.push({layer, net: "", minScale: size > 0 ? 2.5 / size : 0, strokes: strokes.map(points => ({points, width: size * .12, minPx: 1})), regions: []});
    }
    return rows;
  }
  function scene(c, geometry) {
    return {id: ++nextScene, cache: c, rev: c.rev, lib: c.lib, defs: c.defs, geometry, geometryRevision: geometry?.revision,
      geometryProvider: G.WaffleResolvedGeometry, layers: new Map(), recs: new Map(), nets: new Map([["", 0]]), netNames: [""],
      prints: mode === "prints" ? new Map(c.prints) : null, edge: buffer("seg"), air: buffer("seg", 2), airRes: null,
      outline: null, docSig: null, stKey: null, stSel: null, fresh: [], two: null, byId: c.byId, built: 0, active: "Top", dep: new Map(), awaitingMarks: null, maxPad: 0,
      stackDisplay: G.WaffleViaStack?.display, stackEpoch:0, regions: PCB.paintRegions(c.doc), textItems: new Set(), reorder: new Set(), pending: null,
      textBoxes: new Map(), textModules: textModules(),
      guides: retainGuides(), units: displayUnits(), unretained: new Set(),
      // Captions are glyph instances. A page that cannot rasterize the caption font has none.
      captions: !!glyphCell(600, "0"), captionNets};
  }
  // A layer bucket; Multi objects with a layer span (blind and buried vias, and holes of a rigid-flex board whose region
  // lacks layers: PCB.shown) get a bucket per span, so their
  // visibility and dim ink follow those layers (WaffleLayers.onLayer with the object) and their ring shows both colours.
  function L(S, layer, item) {
    const span = layer === "Multi" && item && (item.fromLayer || item.toLayer) ? layer + "\u0001" + (item.fromLayer || "") + "\u0001" + (item.toLayer || "") + (item.landLayers ? "\u0001" + item.landLayers : "") : layer;
    let l = S.layers.get(span);
    if (!l) {
      const rep = span === layer ? null : {fromLayer: item.fromLayer, toLayer: item.toLayer, landLayers: item.landLayers};
      l = {layer, rep, blind: !!rep && WaffleLayers.partialSpan(rep),
        tri: buffer("tri"), seg: buffer("seg", 1), blob: buffer("blob"), viaMarks: buffer("blob"), ptri: buffer("tri"), pseg: buffer("seg"), pblob: buffer("blob"),
        xtri: buffer("tri"), xseg: buffer("seg"), cap: buffer("blob"), kfill: buffer("tri"), kband: buffer("seg"), kdash: buffer("blob")};
      for (const name of [...ITEMS, ...PARTS, ...TEXT, ...CAPTIONS, ...GUIDES]) l[name].geometry = true;
      S.layers.set(span, l);
    }
    return l;
  }
  const netOf = (S, n) => { if (!n) return 0; let v = S.nets.get(n); if (v == null) { v = S.nets.size; S.nets.set(n, v); S.netNames.push(n); } return v; };
  function* bufs(S) { for (const l of S.layers.values()) { for (const k of ITEMS) yield l[k]; for (const k of PARTS) yield l[k]; for (const k of TEXT) yield l[k]; for (const k of CAPTIONS) yield l[k]; for (const k of GUIDES) yield l[k]; } yield S.edge; yield S.air; }

  // Order-maintenance Treap with parent pointers over circular ring vertices:
  // O(log V) spliceAfter and O(log V) exact ring-order comparison with zero float64 precision loss.
  function makeRingOrder(n) {
    let seed = 0x9e3779b9;
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    const left = [], right = [], parent = [], prio = [], stack = [];
    const build = (base, count) => {
      stack.length = 0;
      for (let i = 0; i < count; i++) {
        const u = base + i, p = rand();
        left[u] = -1; right[u] = -1; parent[u] = -1; prio[u] = p;
        let last = -1;
        while (stack.length && prio[stack[stack.length - 1]] < p) last = stack.pop();
        if (last >= 0) { left[u] = last; parent[last] = u; }
        if (stack.length) { const top = stack[stack.length - 1]; right[top] = u; parent[u] = top; }
        stack.push(u);
      }
      return stack[0];
    };
    const merge = (a, b) => {
      if (a < 0) return b;
      if (b < 0) return a;
      if (prio[a] >= prio[b]) {
        const r = merge(right[a], b);
        right[a] = r; if (r >= 0) parent[r] = a;
        return a;
      }
      const l = merge(a, left[b]);
      left[b] = l; if (l >= 0) parent[l] = b;
      return b;
    };
    let root = build(0, n);
    const pu = [], pw = [];
    return {
      compare(u, w) {
        if (u === w) return 0;
        pu.length = 0; pw.length = 0;
        for (let c = u; c >= 0; c = parent[c]) pu.push(c);
        for (let c = w; c >= 0; c = parent[c]) pw.push(c);
        let i = pu.length - 1, j = pw.length - 1;
        while (i > 0 && j > 0 && pu[i - 1] === pw[j - 1]) { i--; j--; }
        const a = pu[i];
        if (i === 0) return pw[j - 1] === left[a] ? 1 : -1;
        if (j === 0) return pu[i - 1] === left[a] ? -1 : 1;
        return pu[i - 1] === left[a] ? -1 : 1;
      },
      spliceAfter(u, base, count) {
        let L = u, R = right[u], cur = u, p = parent[u];
        right[u] = -1;
        if (R >= 0) parent[R] = -1;
        while (p >= 0) {
          const gp = parent[p];
          if (left[p] === cur) {
            left[p] = R; if (R >= 0) parent[R] = p;
            R = p;
          } else {
            right[p] = L; if (L >= 0) parent[L] = p;
            L = p;
          }
          cur = p; p = gp;
        }
        if (L >= 0) parent[L] = -1;
        if (R >= 0) parent[R] = -1;
        root = merge(merge(L, build(base, count)), R);
        if (root >= 0) parent[root] = -1;
      }
    };
  }

  // Y-interval segment tree of linear-envelope edge Treaps for exact lossless horizontal ray shooting
  // in O((V + H) log^2(V + H)) worst-case time across arbitrary (including overlapping-Y and slanted) cutouts.
  function makeEdgeTree(ys, pts, compareOrder) {
    const U = ys.length;
    let S = 1, depth = 0, seed = 0x243f6a88;
    while (S < U) { S <<= 1; depth++; }
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    const roots = new Int32Array(S * 2).fill(-1);
    const nodeY0 = new Float64Array(S * 2), nodeY1 = new Float64Array(S * 2);
    for (let i = 0; i < S; i++) nodeY0[S + i] = nodeY1[S + i] = ys[i < U ? i : U - 1];
    for (let n = S - 1; n >= 1; n--) { nodeY0[n] = nodeY0[n << 1]; nodeY1[n] = nodeY1[(n << 1) | 1]; }
    const eU = [], eW = [], eX0 = [], eX1 = [], eMin0 = [], eMax0 = [], eMin1 = [], eMax1 = [], eL = [], eR = [], ePrio = [], free = [];
    let maxAbsX = 0, splitL = -1, splitR = -1;
    const pull = t => {
      let mn0 = eX0[t], mx0 = mn0, mn1 = eX1[t], mx1 = mn1;
      const l = eL[t], r = eR[t];
      if (l >= 0) {
        if (eMin0[l] < mn0) mn0 = eMin0[l]; if (eMax0[l] > mx0) mx0 = eMax0[l];
        if (eMin1[l] < mn1) mn1 = eMin1[l]; if (eMax1[l] > mx1) mx1 = eMax1[l];
      }
      if (r >= 0) {
        if (eMin0[r] < mn0) mn0 = eMin0[r]; if (eMax0[r] > mx0) mx0 = eMax0[r];
        if (eMin1[r] < mn1) mn1 = eMin1[r]; if (eMax1[r] > mx1) mx1 = eMax1[r];
      }
      eMin0[t] = mn0; eMax0[t] = mx0; eMin1[t] = mn1; eMax1[t] = mx1;
    };
    const cmpKey = (x0, x1, u, t) => x0 !== eX0[t] ? x0 - eX0[t] : x1 !== eX1[t] ? x1 - eX1[t] : u - eU[t];
    const splitBy = (t, x0, x1, u) => {
      if (t < 0) { splitL = -1; splitR = -1; return; }
      if (cmpKey(x0, x1, u, t) > 0) {
        splitBy(eR[t], x0, x1, u);
        eR[t] = splitL; pull(t);
        splitL = t;
      } else {
        splitBy(eL[t], x0, x1, u);
        eL[t] = splitR; pull(t);
        splitR = t;
      }
    };
    const insertNode = (t, id) => {
      if (t < 0) return id;
      if (ePrio[id] > ePrio[t]) {
        splitBy(t, eX0[id], eX1[id], eU[id]);
        eL[id] = splitL; eR[id] = splitR; pull(id);
        return id;
      }
      if (cmpKey(eX0[id], eX1[id], eU[id], t) < 0) eL[t] = insertNode(eL[t], id);
      else eR[t] = insertNode(eR[t], id);
      pull(t);
      return t;
    };
    const mergeTreap = (a, b) => {
      if (a < 0) return b;
      if (b < 0) return a;
      if (ePrio[a] >= ePrio[b]) { eR[a] = mergeTreap(eR[a], b); pull(a); return a; }
      eL[b] = mergeTreap(a, eL[b]); pull(b); return b;
    };
    const eraseNode = (t, x0, x1, u) => {
      if (t < 0) return -1;
      const d = cmpKey(x0, x1, u, t);
      if (d === 0) { const nextRoot = mergeTreap(eL[t], eR[t]); free.push(t); return nextRoot; }
      if (d < 0) eL[t] = eraseNode(eL[t], x0, x1, u);
      else eR[t] = eraseNode(eR[t], x0, x1, u);
      pull(t);
      return t;
    };
    const lowerBound = v => {
      let lo = 0, hi = U;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (ys[mid] < v) lo = mid + 1; else hi = mid; }
      return lo;
    };
    const xAt = (a, b, y) => a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
    const walkRange = (u, w, fn) => {
      const a = pts[u], b = pts[w], ay = a[1], by = b[1];
      if (ay === by) return;
      const lo = lowerBound(ay < by ? ay : by), hi = lowerBound(ay < by ? by : ay) - 1;
      if (lo > hi) return;
      let l = lo + S, r = hi + S;
      while (l <= r) {
        if (l & 1) { fn(l, a, b); l++; }
        if (!(r & 1)) { fn(r, a, b); r--; }
        l >>= 1; r >>= 1;
      }
    };
    return {
      add(u, w) {
        const ax = Math.abs(pts[u][0]), bx = Math.abs(pts[w][0]);
        if (ax > maxAbsX) maxAbsX = ax;
        if (bx > maxAbsX) maxAbsX = bx;
        walkRange(u, w, (node, a, b) => {
          const y0 = nodeY0[node], y1 = nodeY1[node], x0 = xAt(a, b, y0), x1 = y1 === y0 ? x0 : xAt(a, b, y1);
          const id = free.length ? free.pop() : eU.length;
          eU[id] = u; eW[id] = w; eX0[id] = eMin0[id] = eMax0[id] = x0; eX1[id] = eMin1[id] = eMax1[id] = x1;
          eL[id] = -1; eR[id] = -1; ePrio[id] = rand();
          roots[node] = insertNode(roots[node], id);
        });
      },
      remove(u, w) {
        walkRange(u, w, (node, a, b) => {
          const y0 = nodeY0[node], y1 = nodeY1[node], x0 = xAt(a, b, y0), x1 = y1 === y0 ? x0 : xAt(a, b, y1);
          roots[node] = eraseNode(roots[node], x0, x1, u);
        });
      },
      query(mx, my, qi) {
        let bestX = Infinity, bestU = -1;
        // Scale envelope tolerance by un-cancelled vertex magnitude so opposite-signed slanted edges cannot falsely prune.
        const leaf = S + qi, eps = 1e-11 * (1 + maxAbsX);
        for (let shift = depth; shift >= 0; shift--) {
          const node = leaf >> shift, root = roots[node];
          if (root < 0) continue;
          const y0 = nodeY0[node], y1 = nodeY1[node], alpha = y1 === y0 ? 0 : (my - y0) / (y1 - y0), oneMinus = 1 - alpha;
          const visit = t => {
            const lo = oneMinus * eMin0[t] + alpha * eMin1[t], hi = oneMinus * eMax0[t] + alpha * eMax1[t];
            if (hi + eps < mx || lo - eps > bestX) return;
            const l = eL[t];
            if (l >= 0) visit(l);
            const u = eU[t], a = pts[u], b = pts[eW[t]];
            const v = a[0] + (my - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
            if (v >= mx && (v < bestX || v === bestX && compareOrder(u, bestU) < 0)) { bestX = v; bestU = u; }
            const r = eR[t];
            if (r >= 0) visit(r);
          };
          visit(root);
        }
        return bestU < 0 ? null : [bestU, bestX];
      }
    };
  }

  // Joins cutouts into an outer ring by horizontal slits to the right: direct linked-list scan
  // for small hole counts (H <= 8) to avoid tree setup overhead, and an O((V + H) log^2(V + H))
  // Y-interval edge tree + O(log V) ring order-maintenance tree for larger H with exact IEEE-754 parity.
  function bridgeHoles(outer, holes) {
    const n = outer.length;
    if (!n || !holes.length) return outer;
    const pts = outer.slice(), next = new Array(n);
    for (let k = 0; k < n; k++) next[k] = k + 1 === n ? 0 : k + 1;
    const splice = (bestU, x, q) => {
      const M = q[0], w = next[bestU], H = [x, M[1]], L = q.length, m = L + 3, base = pts.length;
      pts.push(H);
      for (let j = 0; j < L; j++) pts.push(q[j]);
      pts.push(M, H);
      for (let t = 0; t < m; t++) next.push(t + 1 < m ? base + t + 1 : w);
      next[bestU] = base;
      return [base, m, w];
    };
    if (holes.length <= 8) {
      for (const q of holes) {
        const M = q[0], mx = M[0], my = M[1];
        let bestX = Infinity, bestU = -1, cur = 0;
        do {
          const w = next[cur], a = pts[cur], b = pts[w], ay = a[1], by = b[1];
          if (ay < by ? ay <= my && my < by : by <= my && my < ay) {
            const v = a[0] + (my - ay) * (b[0] - a[0]) / (by - ay);
            if (v >= mx && v < bestX) { bestX = v; bestU = cur; }
          }
          cur = w;
        } while (cur !== 0);
        if (bestU >= 0) splice(bestU, bestX, q);
      }
    } else {
      const ys = [...new Set(holes.map(q => q[0][1]))].sort((a, b) => a - b);
      const yIndex = new Map();
      for (let i = 0; i < ys.length; i++) yIndex.set(ys[i], i);
      const ringOrder = makeRingOrder(n);
      const edges = makeEdgeTree(ys, pts, ringOrder.compare);
      for (let k = 0; k < n; k++) edges.add(k, next[k]);
      for (const q of holes) {
        const M = q[0], mx = M[0], my = M[1];
        const hit = edges.query(mx, my, yIndex.get(my));
        if (!hit) continue;
        const [bestU, x] = hit;
        edges.remove(bestU, next[bestU]);
        const [base, m, w] = splice(bestU, x, q);
        ringOrder.spliceAfter(bestU, base, m);
        edges.add(bestU, base);
        edges.add(base + m - 1, w);
        for (let j = 0; j < q.length; j++) edges.add(base + 1 + j, base + 2 + j);
      }
    }
    const out = [];
    let cur = 0;
    do { out.push(pts[cur]); cur = next[cur]; } while (cur !== 0);
    return out;
  }

  // The flattened outer and hole rings of each painted area of a shape with cutouts, or null when s.points alone
  // draws it. Fill triangulates each area by bridging its holes with slits; strokes trace each loop without slits.
  function regionLoops(s) {
    const B = G.WaffleBoardShape, areas = s.regionShape?.cutouts?.length && B && PCB.regionAreas(s);
    return areas ? areas.map(({outer, holes}) => ({outer: B.flattenContour(outer), holes: holes.map(c => B.flattenContour(c)).filter(h => h.length >= 3)})) : null;
  }
  function areaRing({outer, holes}) {
    const area = r => { let a = 0; for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
    const ring = area(outer) >= 0 ? outer : outer.slice().reverse();
    if (!holes.length) return ring;
    const bridged = holes.map(h => {
      const q = area(h) <= 0 ? h : h.slice().reverse();
      let m = 0;
      for (let k = 1; k < q.length; k++) if (q[k][0] > q[m][0] || q[k][0] === q[m][0] && q[k][1] < q[m][1]) m = k;
      return [...q.slice(m), ...q.slice(0, m)];
    }).sort((a, b) => b[0][0] - a[0][0]);
    return bridgeHoles(ring, bridged);
  }

  // A tangent-aligned quad encloses a short circular stroke and both round
  // caps. Bound fill cost relative to the stroke; use the old chords for long,
  // very thin or longer-than-semicircle curves rather than overdraw a large quad.
  function arcInstance(edge, width, kind) {
    if (edge.kind !== "arc" || !Number.isFinite(width) || !(width > 0) || fault("arcChord")) return null;
    const sweep = Math.abs(edge.sweep), r = edge.radius, half = rad(sweep / 2);
    if (!(sweep > 0 && sweep <= 180 && Number.isFinite(r) && r > 0)) return null;
    const span = r * Math.sin(half), sag = 2 * r * Math.sin(half / 2) ** 2;
    // At the editor's 8000 device px/mm limit this span would be under 1/16 pixel.
    if (span < 1 / 128000 || sag > 8 * width) return null;
    const angle = rad(-(edge.start + edge.sweep / 2) % 360);
    const x = edge.center[0] + r * Math.cos(angle), y = edge.center[1] + r * Math.sin(angle);
    // Below 1024 mm the Float32 midpoint rounds by less than a quarter of a
    // pixel at maximum zoom. Reserve room for local transforms and proxy edges.
    const extent = span + sag + width;
    if (!(Math.max(Math.abs(x), Math.abs(y)) + 4 * extent + 1 < 1024)) return null;
    // Reuse the straight-track layout. Its final slot distinguishes arcs from cap styles.
    return [x, y, angle, half, r, width, kind, -1];
  }

  // For each pad of a footprint layer, the later pads whose lands can overlap it (their boxes in the
  // footprint's axes do): Map(index, [later indices]), or null when no two pads overlap. Kept per pad list.
  const laterPadCache = new WeakMap();
  function laterPads(pads) {
    if (pads.length < 2) return null;
    if (laterPadCache.has(pads)) return laterPadCache.get(pads);
    const boxes = pads.map(p => {
      const w = p.w || p.diameter || 0, h = p.h || p.diameter || 0;
      // A stack or a custom shape has no single box here: let it reach every pad.
      if (p.padStack || p.poly || !(w > 0 && h > 0)) return [-Infinity, -Infinity, Infinity, Infinity];
      const t = rad(p.angle), c = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t)), hx = (w * c + h * sn) / 2, hy = (w * sn + h * c) / 2;
      return [p.x - hx, p.y - hy, p.x + hx, p.y + hy];
    });
    const byLeft = boxes.map((_, k) => k).sort((a, b) => boxes[a][0] - boxes[b][0]);
    let out = null;
    for (let m = 0; m < byLeft.length; m++) {
      const a = byLeft[m], A = boxes[a];
      for (let n = m + 1; n < byLeft.length; n++) {
        const b = byLeft[n], B = boxes[b];
        if (B[0] > A[2]) break;
        if (B[1] > A[3] || B[3] < A[1]) continue;
        const first = Math.min(a, b), list = (out ||= new Map()).get(first);
        if (list) list.push(Math.max(a, b)); else out.set(first, [Math.max(a, b)]);
      }
    }
    laterPadCache.set(pads, out);
    return out;
  }
  // Reusable emit cursor and hoisted helpers: avoids allocating 9 closures and ~200k arrays during scene build.
  const emitCtx = {S: null, item: null, previous: null, range: 0, used: 0, out: null, captioned: []};
  const ownerKeyBuf = {documentId: "", instancePath: EMPTY_ARR, kind: "item", id: null};
  function takeSlot(E, b, net) {
    const prev = E.previous, old = prev?.[E.range];
    let s;
    if (old && old[0] === b) {
      s = old[1] + E.used; b.dead--;
      if (++E.used === old[2]) { E.range++; E.used = 0; }
    } else {
      if (b.n === b.cap) growBuffer(b, b.n + 1);
      s = b.n++;
      if (prev) E.S.reorder.add(b);
    }
    b.st[2 * s] = 0; b.st[2 * s + 1] = 0; b.own[s] = E.item; b.net[s] = net;
    if (s < b.lo) b.lo = s; if (s > b.hi) b.hi = s; mark(b, s);
    if (b.pages) b.pages[Math.floor(s / PAGE)] = undefined;
    const out = E.out, last = out[out.length - 1];
    if (last && last[0] === b && last[1] + last[2] === s) last[2]++;
    else out.push([b, s, 1]);
    return s;
  }
  function putSeg(E, b, a0, a1, a2, a3, a4, a5, a6, a7, net) {
    const s = takeSlot(E, b, net);
    if (a7 < 0) (b.arcs ??= new Set()).add(s); else b.arcs?.delete(s);
    const f = b.f;
    if (f) {
      const o = s * 8;
      f[o] = a0; f[o + 1] = a1; f[o + 2] = a2; f[o + 3] = a3;
      f[o + 4] = a4; f[o + 5] = a5; f[o + 6] = a6; f[o + 7] = a7;
    } else {
      scratchVals[0] = a0; scratchVals[1] = a1; scratchVals[2] = a2; scratchVals[3] = a3;
      scratchVals[4] = a4; scratchVals[5] = a5; scratchVals[6] = a6; scratchVals[7] = a7;
      stage(b, s, scratchVals.subarray(0, 8));
    }
  }
  function putBlob(E, b, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, net) {
    const s = takeSlot(E, b, net), f = b.f;
    if (f) {
      const o = s * 12;
      f[o] = a0; f[o + 1] = a1; f[o + 2] = a2; f[o + 3] = a3;
      f[o + 4] = a4; f[o + 5] = a5; f[o + 6] = a6; f[o + 7] = a7;
      f[o + 8] = a8; f[o + 9] = a9; f[o + 10] = a10; f[o + 11] = a11;
    } else {
      scratchVals[0] = a0; scratchVals[1] = a1; scratchVals[2] = a2; scratchVals[3] = a3;
      scratchVals[4] = a4; scratchVals[5] = a5; scratchVals[6] = a6; scratchVals[7] = a7;
      scratchVals[8] = a8; scratchVals[9] = a9; scratchVals[10] = a10; scratchVals[11] = a11;
      stage(b, s, scratchVals);
    }
  }
  function putTri(E, b, a0, a1, a2, a3, net) {
    const s = takeSlot(E, b, net), f = b.f;
    if (f) {
      const o = s * 4;
      f[o] = a0; f[o + 1] = a1; f[o + 2] = a2; f[o + 3] = a3;
    } else {
      scratchVals[0] = a0; scratchVals[1] = a1; scratchVals[2] = a2; scratchVals[3] = a3;
      stage(b, s, scratchVals.subarray(0, 4));
    }
  }
  // Reserve a contiguous run of `count` slots during non-replace append (build), updating dirty bounds & E.out once.
  function reserveRun(E, b, count) {
    if (b.n + count > b.cap) growBuffer(b, b.n + count);
    const first = b.n, last = first + count - 1;
    b.n = last + 1;
    if (first < b.lo) b.lo = first; if (last > b.hi) b.hi = last;
    if (b.shi < b.slo) { b.slo = first; b.shi = last; }
    else { if (first < b.slo) b.slo = first; if (last > b.shi) b.shi = last; }
    if (b.pages) for (let p = Math.floor(first / PAGE), pe = Math.floor(last / PAGE); p <= pe; p++) b.pages[p] = undefined;
    const out = E.out, prev = out[out.length - 1];
    if (prev && prev[0] === b && prev[1] + prev[2] === first) prev[2] += count;
    else out.push([b, first, count]);
    return first;
  }
  // Footprint placement transform matching Waffle.placement(item, true) evaluation order with zero allocations.
  function emitSegs(E, b, pts, closed, w, mpx, kind, net, ox, oy, fc, fs, mirror) {
    const n = pts.length, end = n + (closed ? 1 : 0), count = end - 1;
    if (count <= 0) return;
    if (!E.previous && b.f) {
      const first = reserveRun(E, b, count), f = b.f, own = b.own, nets = b.net, st = b.st, item = E.item;
      if (fc === undefined) {
        for (let k = 1, s = first, o = first * 8; k < end; k++, s++, o += 8) {
          const p = pts[k - 1], q = pts[k === n ? 0 : k];
          f[o] = p[0]; f[o + 1] = p[1]; f[o + 2] = q[0]; f[o + 3] = q[1];
          f[o + 4] = w; f[o + 5] = mpx; f[o + 6] = kind; f[o + 7] = 0;
          st[2 * s] = 0; st[2 * s + 1] = 0; own[s] = item; nets[s] = net;
        }
      } else if (mirror) {
        for (let k = 1, s = first, o = first * 8; k < end; k++, s++, o += 8) {
          const p = pts[k - 1], q = pts[k === n ? 0 : k];
          f[o] = ox - p[0] * fc - p[1] * fs; f[o + 1] = oy - p[0] * fs + p[1] * fc;
          f[o + 2] = ox - q[0] * fc - q[1] * fs; f[o + 3] = oy - q[0] * fs + q[1] * fc;
          f[o + 4] = w; f[o + 5] = mpx; f[o + 6] = kind; f[o + 7] = 0;
          st[2 * s] = 0; st[2 * s + 1] = 0; own[s] = item; nets[s] = net;
        }
      } else {
        for (let k = 1, s = first, o = first * 8; k < end; k++, s++, o += 8) {
          const p = pts[k - 1], q = pts[k === n ? 0 : k];
          f[o] = ox + p[0] * fc - p[1] * fs; f[o + 1] = oy + p[0] * fs + p[1] * fc;
          f[o + 2] = ox + q[0] * fc - q[1] * fs; f[o + 3] = oy + q[0] * fs + q[1] * fc;
          f[o + 4] = w; f[o + 5] = mpx; f[o + 6] = kind; f[o + 7] = 0;
          st[2 * s] = 0; st[2 * s + 1] = 0; own[s] = item; nets[s] = net;
        }
      }
      return;
    }
    if (fc === undefined) {
      for (let k = 1; k < end; k++) {
        const p = pts[k - 1], q = pts[k === n ? 0 : k];
        putSeg(E, b, p[0], p[1], q[0], q[1], w, mpx, kind, 0, net);
      }
    } else if (mirror) {
      for (let k = 1; k < end; k++) {
        const p = pts[k - 1], q = pts[k === n ? 0 : k];
        putSeg(E, b, ox - p[0] * fc - p[1] * fs, oy - p[0] * fs + p[1] * fc, ox - q[0] * fc - q[1] * fs, oy - q[0] * fs + q[1] * fc, w, mpx, kind, 0, net);
      }
    } else {
      for (let k = 1; k < end; k++) {
        const p = pts[k - 1], q = pts[k === n ? 0 : k];
        putSeg(E, b, ox + p[0] * fc - p[1] * fs, oy + p[0] * fs + p[1] * fc, ox + q[0] * fc - q[1] * fs, oy + q[0] * fs + q[1] * fc, w, mpx, kind, 0, net);
      }
    }
  }
  function emitFill(E, b, pts, board, kind, net, ox, oy, fc, fs, mirror) {
    const tris = G.Waffle.triangulateRing(pts, undefined, "paint"), bFlag = board ? 1 : 0;
    if (!tris.length) return;
    if (!E.previous && b.n + tris.length * 3 > b.cap) growBuffer(b, b.n + tris.length * 3);
    if (fc === undefined) {
      for (let t = 0; t < tris.length; t++) {
        const tr = tris[t];
        putTri(E, b, tr[0][0], tr[0][1], bFlag, kind, net);
        putTri(E, b, tr[1][0], tr[1][1], bFlag, kind, net);
        putTri(E, b, tr[2][0], tr[2][1], bFlag, kind, net);
      }
    } else if (mirror) {
      for (let t = 0; t < tris.length; t++) {
        const tr = tris[t];
        for (let m = 0; m < 3; m++) {
          const p = tr[m];
          putTri(E, b, ox - p[0] * fc - p[1] * fs, oy - p[0] * fs + p[1] * fc, bFlag, kind, net);
        }
      }
    } else {
      for (let t = 0; t < tris.length; t++) {
        const tr = tris[t];
        for (let m = 0; m < 3; m++) {
          const p = tr[m];
          putTri(E, b, ox + p[0] * fc - p[1] * fs, oy + p[0] * fs + p[1] * fc, bFlag, kind, net);
        }
      }
    }
  }
  function emitFillCustom(E, b, pts, kind, net, x, y, a, s, ox, oy, fc, fs, mirror) {
    const tris = G.Waffle.triangulateRing(pts, undefined, "paint");
    for (let t = 0; t < tris.length; t++) {
      const tr = tris[t];
      for (let m = 0; m < 3; m++) {
        const q = tr[m], lx = x + q[0] * a - q[1] * s, ly = y + q[0] * s + q[1] * a;
        if (fc === undefined) putTri(E, b, lx, ly, 0, kind, net);
        else if (mirror) putTri(E, b, ox - lx * fc - ly * fs, oy - lx * fs + ly * fc, 0, kind, net);
        else putTri(E, b, ox + lx * fc - ly * fs, oy + lx * fs + ly * fc, 0, kind, net);
      }
    }
  }
  // A dashed one-pixel-or-wider line along a path: dash and gap in CSS px, the phase running on along the path.
  function emitDashes(E, l, pts, closed, width, dash, gap, cutout, net, ox, oy, fc, fs, mirror) {
    let along = 0;
    const n = pts.length, end = n + (closed ? 1 : 0), cutFlag = cutout ? 1 : 0;
    for (let k = 1; k < end; k++) {
      const p = pts[k - 1], q = pts[k === n ? 0 : k];
      let ax, ay, bx, by;
      if (fc === undefined) { ax = p[0]; ay = p[1]; bx = q[0]; by = q[1]; }
      else if (mirror) { ax = ox - p[0] * fc - p[1] * fs; ay = oy - p[0] * fs + p[1] * fc; bx = ox - q[0] * fc - q[1] * fs; by = oy - q[0] * fs + q[1] * fc; }
      else { ax = ox + p[0] * fc - p[1] * fs; ay = oy + p[0] * fs + p[1] * fc; bx = ox + q[0] * fc - q[1] * fs; by = oy + q[0] * fs + q[1] * fc; }
      putBlob(E, l.kdash, ax, ay, bx, by, width, 1, along, dash, gap, 1, cutFlag, 0, net);
      along += Math.hypot(bx - ax, by - ay);
    }
  }
  // WafflePCBDraw.drawKeepout: an area is hatched inside a dashed boundary; a line or arc is a band at 35 %
  // with a dashed spine.
  function emitKeepout(E, l, s, net, ox, oy, fc, fs, mirror) {
    const pts = s.points;
    if (!pts || pts.length < 2) return;
    if (s.fill && pts.length > 2) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < pts.length; k++) {
        const q = pts[k];
        if (q[0] < x0) x0 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[0] > x1) x1 = q[0]; if (q[1] > y1) y1 = q[1];
      }
      const ext = x1 - x0 + y1 - y0, tris = G.Waffle.triangulateRing(pts, undefined, "paint");
      for (let t = 0; t < tris.length; t++) {
        const tr = tris[t];
        for (let m = 0; m < 3; m++) {
          const q = tr[m];
          let ax, ay;
          if (fc === undefined) { ax = q[0]; ay = q[1]; }
          else if (mirror) { ax = ox - q[0] * fc - q[1] * fs; ay = oy - q[0] * fs + q[1] * fc; }
          else { ax = ox + q[0] * fc - q[1] * fs; ay = oy + q[0] * fs + q[1] * fc; }
          putTri(E, l.kfill, ax, ay, q[0] + q[1] - x0 - y0, ext, net);
        }
      }
      emitDashes(E, l, pts, true, 0, 6, 4, false, net, ox, oy, fc, fs, mirror);
    } else {
      emitSegs(E, l.kband, pts, !!s.closed, s.width || 0, 1, 0, net, ox, oy, fc, fs, mirror);
      emitDashes(E, l, pts, !!s.closed, 0, 6, 4, false, net, ox, oy, fc, fs, mirror);
    }
  }
  // Lettering (WaffleCanvas.partVectorText, itemVectorText) as segments and triangles in its layers' text buffers.
  function emitLetters(E, lettering) {
    const S = E.S;
    for (let ti = 0; ti < lettering.length; ti++) {
      const t = lettering[ti], l = L(S, t.layer), net = netOf(S, t.net), kind = TEXT_KIND + t.minScale;
      if (!(t.minScale >= l.xseg.textFrom)) l.xseg.textFrom = l.xtri.textFrom = t.minScale;
      const strokes = t.strokes;
      for (let si = 0; si < strokes.length; si++) {
        const stroke = strokes[si], pts = stroke.points, least = stroke.minPx ?? .8;
        if (pts.length === 1) putSeg(E, l.xseg, pts[0][0], pts[0][1], pts[0][0], pts[0][1], stroke.width, least, kind, 0, net);
        else emitSegs(E, l.xseg, pts, false, stroke.width, least, kind, net);
      }
      const regions = t.regions;
      for (let ri = 0; ri < regions.length; ri++) if (regions[ri].length > 2) emitFill(E, l.xtri, regions[ri], false, kind, net);
      if (t.preview) { l.xtri.textBoxes = true; emitFill(E, l.xtri, t.preview, false, -kind, net); }
    }
  }
  // drawPad: land (shape), then the drill in the via-hole or pad-hole colour, then a non-plated hole's edge.
  function emitPad(E, l, parts, p0, x, y, local, angle, kind, net, ox, oy, fc, fs, mirror, over) {
    const S = E.S, g = PCB.padGeometry(p0, S.active, l.layer);
    if (!g) return;
    if (S.captions) E.captioned.push(l, p0, g, net, over);
    const {w, h, shape, min: m} = g, blobs = parts ? l.pblob : l.blob;
    let drill = g.drill > 0 ? g.drill / 2 : 0;
    const npth = g.holeOnly ? 1 : 0, holeKind = p0.kind === "via" ? 1 : 2;
    const slot = drill > 0 && g.slotLength > g.drill, unplated = npth || p0.plated === false;
    let hasHole = false, hx = 0, hy = 0, hw = 0, hh = 0, ha = 0, hcode = 0, hdrill = 0, hedge = 0;
    if (drill && (slot || unplated && !npth || g.x !== p0.x || g.y !== p0.y)) {
      hasHole = true;
      if (fc === undefined) { hx = x; hy = y; }
      else if (mirror) { hx = ox - x * fc - y * fs; hy = oy - x * fs + y * fc; }
      else { hx = ox + x * fc - y * fs; hy = oy + x * fs + y * fc; }
      hedge = unplated ? 1 : 0; hdrill = drill;
      if (slot) { hw = g.slotLength / 2; hh = drill; ha = angle + (mirror ? -1 : 1) * rad(g.slotAngle || 0); hcode = 10; }
      else { hw = drill; hh = drill; ha = angle; hcode = 5; }
      drill = 0;
    }
    x += g.x - p0.x; y += g.y - p0.y;
    const turn = rad(g.angle - (p0.angle || 0)); local += turn; angle += mirror ? -turn : turn;
    if (!npth && m > S.maxPad) S.maxPad = m;
    if (shape === "custom" && g.poly?.length > 2) {
      const a = Math.cos(local), s = Math.sin(local);
      if (!npth) emitFillCustom(E, parts ? l.ptri : l.tri, PCB.padPolygon(g), kind, net, x, y, a, s, ox, oy, fc, fs, mirror);
      if (!hasHole && (drill || npth)) {
        const wx = fc === undefined ? x : mirror ? ox - x * fc - y * fs : ox + x * fc - y * fs;
        const wy = fc === undefined ? y : mirror ? oy - x * fs + y * fc : oy + x * fs + y * fc;
        putBlob(E, blobs, wx, wy, w / 2, h / 2, angle, 5, 0, kind, drill, holeKind, 0, npth, net);
      }
    } else if (!(hasHole && npth)) {
      const code = shape === "circle" || shape === "ellipse" ? 0 : shape === "octagon" ? 3 : shape === "roundrect" || shape === "obround" ? 2 : 1;
      const wx = fc === undefined ? x : mirror ? ox - x * fc - y * fs : ox + x * fc - y * fs;
      const wy = fc === undefined ? y : mirror ? oy - x * fs + y * fc : oy + x * fs + y * fc;
      putBlob(E, blobs, wx, wy, w / 2, h / 2, angle, code, code === 2 ? g.r : g.t, kind, drill, holeKind, 0, npth, net);
    }
    if (hasHole) putBlob(E, blobs, hx, hy, hw, hh, ha, hcode, 0, kind, hdrill, holeKind, 0, hedge, net);
  }
  // After the lands, so an object's slots stay in a few runs.
  // Canvas paints a footprint's pads in order, each land then its caption, so a later pad of the same layer
  // covers an earlier caption. Here every caption follows every land: a glyph under a later land is hidden.
  function emitCaptions(E, parent) {
    const S = E.S, captioned = E.captioned;
    for (let n = 0; n < captioned.length; n += 5) {
      const g = captioned[n + 2], over = captioned[n + 4];
      let covered = null, placed = null;
      if (over?.length) {
        placed = G.WaffleResolvedLand.place(g, parent);
        const cx = placed.at[0], cy = placed.at[1];
        covered = (x0, y0, x1, y1) => {
          let m = 0;
          const ax0 = cx + x0, ay0 = cy + y0, ax1 = cx + x1, ay1 = cy + y1;
          const bx0 = cx - x1, bx1 = cx - x0;
          for (let q = 0; q < over.length; q++) {
            const o = over[q];
            if (o[1] < ay1 && o[3] > ay0) {
              if (o[0] < ax1 && o[2] > ax0) m |= 1;
              if (o[0] < bx1 && o[2] > bx0) m |= 2;
              if (m === 3) break;
            }
          }
          return m;
        };
      }
      if (!emitCaptionGlyphs(E, captioned[n].cap, captioned[n + 1], parent, g, captioned[n + 3], S.captionNets, covered, placed)) {
        S.captions = false;
        return;
      }
    }
  }
  // One object's instances; returns the slots it took ([buffer, first, count] triples).
  function emit(S, i, previous, geometry = S.geometry) {
    const E = emitCtx, out = [];
    E.S = S; E.item = i; E.previous = previous; E.range = 0; E.used = 0; E.out = out; E.captioned.length = 0;
    try {
      let dep = false;
      if (i.kind === "part") {
        const def = PCB.readDefinition(S.defs, i.def, S.cache.doc, i), fp = def?.footprint;
        if (!fp) return out;
        const a = rad(i.angle), fc = Math.cos(a), fs = Math.sin(a), ox = i.x, oy = i.y, mirror = !!i.mirror;
        const active = S.active, groups = PCB.footprintLayers(i, fp);
        let hasGuides = false;
        for (let gi = 0; gi < groups.length; gi++) {
          const group = groups[gi], l = L(S, group.layer), shapes = group.shapes;
          for (let si = 0; si < shapes.length; si++) {
            const s = shapes[si];
            if (s.kind === "text") continue;
            // drawShape: a keep-out shape, else a cutout's dashed outline.
            if (s.cutout || s.keepout) {
              hasGuides = true;
              if (!S.guides) continue;
              if (s.keepout) emitKeepout(E, l, s, netOf(S, s.net), ox, oy, fc, fs, mirror);
              else if (s.points?.length > 1) emitDashes(E, l, s.points, true, s.width || 0, 4, 3, true, netOf(S, s.net), ox, oy, fc, fs, mirror);
              continue;
            }
            // Native style-only overlay outlines use the beta GPU hairline.
            // The ordinary 2D pen also drives the vector print output.
            const legacySilk = s.style === "silk" && !s.layer && s.width == null && (s.closed || s.fill);
            const net = netOf(S, s.net), w = legacySilk ? (s.fill ? null : 0) : PCB.shapeStrokeWidth(s);
            if (s.kind === "circle") {
              const cx = mirror ? ox - s.x * fc - s.y * fs : ox + s.x * fc - s.y * fs;
              const cy = mirror ? oy - s.x * fs + s.y * fc : oy + s.x * fs + s.y * fc;
              if (s.fill) putBlob(E, l.pblob, cx, cy, s.r, s.r, 0, 0, legacySilk ? 1 : 0, 0, 0, 0, 0, 0, net);
              if (w !== null) putBlob(E, l.pblob, cx, cy, s.r + w / 2, s.r + w / 2, 0, 4, s.r, 0, 0, 0, w === 0 && !legacySilk ? 1 : 0, 0, net);
            } else if (s.points?.length) {
              const loops = s.fill ? regionLoops(s) : null;
              if (loops) {
                for (const area of loops) {
                  emitFill(E, l.ptri, areaRing(area), s.style === "package", 0, net, ox, oy, fc, fs, mirror);
                  if (w !== null) for (const ring of [area.outer, ...area.holes]) emitSegs(E, l.pseg, ring, true, w, .9, 0, net, ox, oy, fc, fs, mirror);
                }
              } else {
                if (s.fill) emitFill(E, l.ptri, s.points, s.style === "package", 0, net, ox, oy, fc, fs, mirror);
                if (w !== null) emitSegs(E, l.pseg, s.points, s.closed, w, .9, 0, net, ox, oy, fc, fs, mirror);
              }
            }
          }
          const pads = group.pads, later = S.captions ? laterPads(pads) : null;
          for (let k = 0; k < pads.length; k++) {
            const pin = pads[k], p = PCB.shown(pin, i, S.regions), own = p === pin ? l : L(S, group.layer, p);
            if (stacked(p)) dep = true;
            const local = rad(p.angle);
            // The board boxes of the later lands that can reach this one.
            let over = null;
            const list = later?.get(k);
            if (list) {
              for (let m = 0; m < list.length; m++) {
                const g = PCB.padGeometry(pads[list[m]], active, l.layer);
                if (!g) continue;
                const wx = mirror ? ox - g.x * fc - g.y * fs : ox + g.x * fc - g.y * fs;
                const wy = mirror ? oy - g.x * fs + g.y * fc : oy + g.x * fs + g.y * fc;
                const turn = a + (mirror ? -1 : 1) * rad(g.angle), c = Math.abs(Math.cos(turn)), sn = Math.abs(Math.sin(turn));
                const hx = (g.w * c + g.h * sn) / 2, hy = (g.w * sn + g.h * c) / 2;
                (over ||= []).push([wx - hx, wy - hy, wx + hx, wy + hy]);
              }
            }
            emitPad(E, own, true, p, p.x, p.y, local, a + (mirror ? -local : local), 3, netOf(S, PCB.padNet(p, i)), ox, oy, fc, fs, mirror, over);
          }
        }
        if (E.captioned.length) emitCaptions(E, i);
        // Lettering and guides stay resident with the part. What a module that has not loaded leaves out is
        // noted: render keeps the board on the 2D renderer until it arrives.
        const lettering = G.WaffleCanvas?.partVectorText?.(i, def, S.cache.doc);
        if (lettering) emitLetters(E, lettering);
        if (!lettering || !S.guides && hasGuides) S.unretained.add(i.id);
      } else if (twoD(i)) {
        if (i.kind === "label") {
          // A text object's lettering is retained like a part's. Its selection box goes on the overlay.
          const lettering = G.WaffleCanvas?.itemVectorText?.(i, S.cache.doc);
          if (lettering) { emitLetters(E, lettering); if (lettering[0]?.box) S.textBoxes.set(i.id, lettering[0].box); }
          else S.unretained.add(i.id);
        } else if (i.kind !== "netlabel") {
          // drawItem: a keep-out, else a dimension. Both are retained whole.
          if (!S.guides) S.unretained.add(i.id);
          else if (i.keepout === true && i.points) emitKeepout(E, L(S, boardLayer(i)), i, netOf(S, i.net));
          else if (i.dimension) emitLetters(E, dimensionLettering(i));
        }
        return out;
      } else if (i.kind === "track" && geometry) {
        // The instances are uploaded and kept on the GPU: the resolved features are not kept (once).
        let key;
        if (S.cache.panel) key = sourceOwner(S.cache, i.id);
        else { ownerKeyBuf.documentId = S.cache.doc.id; ownerKeyBuf.id = i.id; key = ownerKeyBuf; }
        const owner = geometry.owner(key, true), features = owner?.features;
        let path, samples;
        if (features) {
          const trackFault = fault("trackWidth");
          for (let fi = 0; fi < features.length; fi++) {
            const {key: fkey, ink, net} = features[fi];
            if (ink.kind !== "stroke") continue;
            const track = fkey.role === "track", {seg} = L(S, fkey.layer), n = netOf(S, net);
            const width = ink.width * (trackFault && track ? .9 : 1), kind = +track, edges = ink.centerline;
            for (let ei = 0; ei < edges.length; ei++) {
              const edge = edges[ei];
              if (edge.kind === "line") putSeg(E, seg, edge.a[0], edge.a[1], edge.b[0], edge.b[1], width, 1, kind, 0, n);
              else {
                const arc = arcInstance(edge, width, kind);
                if (arc) putSeg(E, seg, arc[0], arc[1], arc[2], arc[3], arc[4], arc[5], arc[6], arc[7], n);
                else {
                  if (path !== edge) { path = edge; samples = G.WaffleGeometryCurves.flatten([edge], TRACK_CHORD_ERROR); }
                  emitSegs(E, seg, samples, false, width, 1, kind, n);
                }
              }
            }
          }
        }
      } else if (i.points?.length) {
        const layer = boardLayer(i), l = L(S, layer), net = netOf(S, i.net), w = PCB.boardStrokeWidth(i), track = i.kind === "track";
        if (i.cutout) {
          if (i.points.length > 1) emitDashes(E, l, i.points, true, i.width || 0, 4, 3, true, net);
        } else {
          const curves = G.WaffleGeometryCurves;
          const sourceArc = track && !i.fill && i.arc && G.Waffle.pathArc(i);
          const edge = sourceArc && curves.arcEdge(sourceArc);
          let points = edge ? null : i.points;
          const loops = i.fill ? regionLoops(i) : null;
          if (i.fill) {
            if (loops) for (const area of loops) emitFill(E, l.tri, areaRing(area), false, 0, net);
            else emitFill(E, l.tri, i.points, false, 0, net);
          }
          if (w !== null) {
            const width = w * (fault("trackWidth") && track ? .9 : 1), kind = +track;
            const arc = edge && arcInstance(edge, width, kind);
            if (arc) putSeg(E, l.seg, arc[0], arc[1], arc[2], arc[3], arc[4], arc[5], arc[6], arc[7], net);
            else if (loops) for (const area of loops) for (const ring of [area.outer, ...area.holes]) emitSegs(E, l.seg, ring, true, width, 1, kind, net);
            else {
              points ??= curves.pathPoints(i, TRACK_CHORD_ERROR);
              emitSegs(E, l.seg, points, points === i.points && (i.kind === "polygon" || i.closed), width, 1, kind, net);
            }
          }
          const openings = PCB.traceOpenings(i, layer);
          for (let oi = 0; oi < openings.length; oi++) {
            const opening = openings[oi], film = L(S, opening.layer);
            const openLoops = opening.fill ? (opening.regionShape === i.regionShape ? loops : regionLoops(opening)) : null;
            if (opening.fill) {
              if (openLoops) for (const area of openLoops) emitFill(E, film.tri, areaRing(area), false, 0, 0);
              else emitFill(E, film.tri, opening.points, false, 0, 0);
            }
            if (opening.width > 0) {
              const arc = edge && arcInstance(edge, opening.width, 0);
              if (arc) putSeg(E, film.seg, arc[0], arc[1], arc[2], arc[3], arc[4], arc[5], arc[6], arc[7], 0);
              else if (openLoops) for (const area of openLoops) for (const ring of [area.outer, ...area.holes]) emitSegs(E, film.seg, ring, true, opening.width, 1, 0, 0);
              else {
                points ??= curves.pathPoints(i, TRACK_CHORD_ERROR);
                emitSegs(E, film.seg, points, points === i.points && (i.kind === "polygon" || i.closed), opening.width, 1, 0, 0);
              }
            }
          }
        }
      } else if (i.kind === "via" || i.kind === "pad") {
        if (fault("smallVias") && i.kind === "via" && (i.diameter || 0) < .7) return out;
        if (stacked(i)) dep = true;
        const p = PCB.shown(i, null, S.regions), layer = L(S, boardLayer(i), p), net = netOf(S, i.net), ang = rad(i.angle);
        emitPad(E, layer, false, p, i.x, i.y, ang, ang, i.kind === "via" ? 2 : 3, net);
        if (E.captioned.length) emitCaptions(E, null);
        if (marked(i)) {
          const markGeom = G.WaffleViaStack?.markGeometry;
          if (!markGeom) (S.awaitingMarks ||= new Map()).set(i.id, i);
          const markVal = markGeom?.(i);
          if (markVal) {
            const r = markVal.diameter / 2;
            if (markVal.fill) putBlob(E, layer.viaMarks, i.x, i.y, r, r, 0, markVal.fill === "#b58a4c" ? 7 : 8, 0, 2, 0, 0, markVal.minDrillPx, 0, net);
            if (markVal.ring) putBlob(E, layer.viaMarks, i.x, i.y, r, r, 0, 9, markVal.ringWidth, 2, 0, markVal.minRingPx, markVal.minDrillPx, 0, net);
          }
        }
      }
      if (dep) S.dep.set(i.id, i);
      return out;
    } finally {
      E.S = E.item = E.previous = E.out = null;
      E.captioned.length = 0;
    }
  }
  function kill(S, id) {
    const r = S.recs.get(id);
    S.dep.delete(id); S.awaitingMarks?.delete(id); S.textBoxes.delete(id); S.unretained?.delete(id);
    if (!r) return;
    for (const [b, s, n] of r) {
      for (let k = s; k < s + n; k++) {
        b.arcs?.delete(k); b.own[k] = null; b.st[2 * k] = -1;
      }
      b.dead += n; mark(b, s); mark(b, s + n - 1);
    }
    S.recs.delete(id);
  }
  // The record kept per object is an exact-size copy: the list emit() grew by pushing has room for
  // many more ranges than the one or two most objects take.
  function add(S, i, previous, geometry) {
    const r = emit(S, i, previous, geometry);
    if (r.length) {
      S.recs.set(i.id, r.length === 1 ? [r[0]] : r.slice());
      for (let k = 0; k < r.length; k++) S.fresh.push(r[k]);
    }
    return r;
  }
  function replace(S, i, insertedBefore, geometry) {
    const previous = S.recs.get(i.id); kill(S, i.id);
    const next = add(S, i, previous, geometry);
    if (insertedBefore && !previous) for (const [b] of next) S.reorder.add(b);
  }
  // Only a new or expanded object inserted before other geometry needs its layer buffer reordered.
  // A move or property change with the same slots writes those instances back in place.
  function reorder(S) {
    if (!S.reorder.size) return;
    // (The cache's ranks grow along its list where it keeps them: canvas.js ranksOf.)
    const ranks = S.cache.ranks, order = ranks || new Map(S.cache.all.map((item, index) => [item, index]));
    for (const b of S.reorder) {
      const slots = [];
      for (let s = 0; s < b.n; s++) if (b.own[s]) slots.push(s);
      slots.sort((a, z) => order.get(b.own[a]) - order.get(b.own[z]));
      const owners = b.own, values = b.f, nets = b.net, {staged, moved, arcs} = b;
      b.own = new Array(b.cap); b.net = new Int32Array(nets.length);
      clear(b);
      if (values) b.f = new Float32Array(values.length); else { b.staged = noStage(); b.moved = new Int32Array(slots.length); }
      let last = null, range;
      for (const src of slots) {
        const i = owners[src], s = b.n++, written = values ? values.subarray(src * b.stride, (src + 1) * b.stride) : stagedAt(b, staged, src);
        writeSlot(b, s, written, i, nets[src]);
        if (!values) { b.moved[s] = written ? -1 : moved && src < moved.length ? moved[src] : src; if (arcs?.has(src)) (b.arcs ??= new Set()).add(s); }
        if (i === last) range[2]++;
        else {
          const recs = S.recs.get(i.id).filter(r => r[0] !== b);
          recs.push(range = [b, s, 1]); S.recs.set(i.id, recs.slice()); last = i;
        }
      }
    }
    S.reorder.clear(); S.stKey = null; S.fresh.length = 0;
  }
  // Where a layer's fills draw among its segments, both in document order: [{at, first, end}], the fill
  // vertices first..end before segment slot at. A shape's own outline follows its fill.
  function fillOrder(S, l) {
    const tri = l.tri, seg = l.seg, key = [S.rev, tri.n, seg.n, tri.dead, seg.dead].join("|");
    if (l.fillOrder?.key === key) return l.fillOrder.runs;
    if (S.itemOrder?.rev !== S.rev) S.itemOrder = {rev: S.rev, of: S.cache.ranks || new Map(S.cache.all.map((item, n) => [item, n]))};
    const of = S.itemOrder.of, runs = [];
    let s = 0, owner = null, rank = 0;
    for (let v = 0; v < tri.n;) {
      const o = tri.own[v];
      if (!o) { v++; continue; }
      let e = v + 1;
      while (e < tri.n && tri.own[e] === o) e++;
      const at = of.get(o) ?? Infinity;
      for (; s < seg.n; s++) {
        const q = seg.own[s];
        if (!q) continue;
        if (q !== owner) { owner = q; rank = of.get(q) ?? Infinity; }
        if (rank >= at) break;
      }
      const last = runs[runs.length - 1];
      // Slots between two fills of one run are dead: they draw nothing.
      if (last && last.at === s) last.end = e; else runs.push({at: s, first: v, end: e});
      v = e;
    }
    l.fillOrder = {key, runs};
    return runs;
  }
  // Several input events can arrive before the next paint or while a split is inactive.
  function mergeBounds(a, b) {
    if (!a || !b) return a || b;
    return [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.max(a[2],b[2]), Math.max(a[3],b[3])];
  }
  function damage(I, c, delta) {
    const st = views.get(I), S = st?.scene?.cache === c ? st.scene : st?.parked.get(c);
    const over = st?.over;
    if (over?.doc === c.doc && over.kind !== "viewport") {
      over.shrink = (over.to === delta.from ? over.shrink : 0) - (delta.sizeDelta || 0);
      over.to = delta.to;
    }
    if (!S) return;
    let p = S.pending;
    if (!p || p.to !== delta.from) p = S.pending = {from: delta.from, changed: new Map(), removed: new Map(), appendOnly: true, poursChanged: false, known: true, itemsKnown: true, box: null};
    for (const r of delta.removed) { p.changed.delete(r.id); if (!p.removed.has(r.id)) p.removed.set(r.id, r); }
    for (const i of delta.changed) p.changed.set(i.id, i);
    p.to = delta.to; p.appendOnly &&= delta.appendOnly; p.poursChanged ||= delta.poursChanged;
    p.known &&= delta.known; p.itemsKnown &&= delta.itemsKnown ?? delta.known;
    p.box = mergeBounds(p.box, delta.box);
  }

  function freeScene(st, S) {
    if (!S) return;
    for (const b of bufs(S)) free(st.gl, b);
    if (S.outline) { const o = S.outline; st.gl.deleteVertexArray(o.vao); st.gl.deleteBuffer(o.vb); st.gl.deleteBuffer(o.ib); S.outline = null; }
  }
  function build(st, c, active, transient, geometry = transient ? null : committedGeometry(c)) {
    const t = now();
    freeScene(st, st.scene);
    const S = scene(c, geometry);
    S.active = active; S.transient = transient;
    for (const i of c.all) { add(S, i); if (twoD(i)) S.textItems.add(i); }
    for (const b of bufs(S)) trimBuffer(b);
    S.built = now() - t;
    st.scene = S; st.stats.builds++; st.stats.buildMs = S.built; st.checkMemory = true;
    return S;
  }
  // The objects an edit changed: canvas.js's snapshots (mode "prints") or the undo journal. A document
  // switch parks this scene and takes back a parked one (canvas-fast.js parks canvas.js's caches the same way).
  function update(st, c, active, transient = false, netNames = true) {
    captionNets = netNames;
    let S = st.scene;
    const switchedDoc = !S || S.cache?.doc !== c.doc;
    const panelRoot = switchedDoc || S.cache !== c ? (G.WafflePanel?.projectionOf?.(c.doc)?.root || null) : null;
    const samePanel = !!(panelRoot && S && G.WafflePanel?.projectionOf?.(S.cache?.doc)?.root === panelRoot);
    const r = switchedDoc || S?.cache !== c ? gpuRanker() : null;
    if (switchedDoc && !samePanel) {
      const k = docKey(c.doc);
      if (k) r?.touch(k);
    }
    // The spatial cache may rebuild on a definition or board metadata edit.
    // Keep the GPU slots if the same item array still has a committed lineage.
    const rebound = S?.geometry && S.cache !== c && S.cache.doc === c.doc && S.cache.items === c.items;
    if (S && S.cache !== c && !rebound) {
      trimPourAlternates(st, 0);
      const back = st.parked.get(c);
      st.parked.delete(c);
      if (!st.lean && S.cache.doc !== c.doc && !samePanel) {
        const prevKey = docKey(S.cache.doc);
        if (prevKey) r?.seed?.(prevKey);
        st.parked.set(S.cache, S);
      } else freeScene(st, S);
      for (const [old, scene] of st.parked) if (old.doc === c.doc || (panelRoot && G.WafflePanel?.projectionOf?.(old.doc)?.root === panelRoot)) { freeScene(st, scene); st.parked.delete(old); }
      while (st.parked.size > 2) {
        const picked = r?.pickVictim(st.parked.keys(), k => docKey(k?.doc));
        const victim = st.parked.has(picked) ? picked : st.parked.keys().next().value;
        freeScene(st, st.parked.get(victim));
        st.parked.delete(victim);
      }
      st.scene = S = back || null;
    }
    if (!S || S.lib !== c.lib && !rebound) return build(st, c, active, transient);
    // Captions hold their text: showing or hiding net names lays every one out again.
    if (S.captions && S.captionNets !== netNames) return build(st, c, active, transient);
    // So does another state of a board's regions with every hole.
    if (S.regions !== PCB.paintRegions(c.doc)) return build(st, c, active, transient);
    const stackDisplay=G.WaffleViaStack?.display, stackChanged=S.stackDisplay!==stackDisplay;
    if (S.awaitingMarks?.size && G.WaffleViaStack?.markGeometry) {
      // The board can start drawing before the idle-loaded via stack module.
      const pending = S.awaitingMarks;
      S.awaitingMarks = null;
      for (const item of pending.values()) if (c.byId.get(item.id) === item) replace(S, item);
    }
    const providerChanged = S.geometryProvider !== G.WaffleResolvedGeometry ||
      !!c.panel && c.panel.revision!==S.geometryRevision;
    const modules = textModules();
    if (modules.some((m, k) => m !== S.textModules[k])) {
      // A lettering or drawing module arrived: text, keep-outs and dimensions are laid out again.
      S.textModules = modules; S.guides = retainGuides();
      for (const item of S.textItems) if (c.byId.get(item.id) === item) replace(S, item);
      reorder(S);
    }
    const units = displayUnits();
    if (units !== S.units) {
      // A dimension's value is lettered in the display units.
      S.units = units;
      for (const item of S.textItems) if (item.dimension && c.byId.get(item.id) === item) replace(S, item);
      reorder(S);
    }
    if (S.rev === c.rev && S.active === active && !stackChanged && !providerChanged && S.transient === transient) return S;
    const t = now();
    let n = 0, ink = null;
    if (!transient && (S.rev !== c.rev || providerChanged || S.transient)) {
      const geometry = committedGeometry(c);
      if (!!geometry !== !!S.geometry) return build(st, c, active, transient, geometry);
      const revision = geometry?.revision;
      ink = revision===S.geometryRevision ? null : c.panel ? G.WafflePanel.projectedChanges(c.panel,S.geometryRevision) :
        geometry.changes(S.geometryRevision);
      if (ink?.kind === "cold") return build(st, c, active, transient, geometry);
      S.geometry = geometry; S.geometryRevision = revision; S.geometryProvider = G.WaffleResolvedGeometry;
    }
    S.transient = transient;
    if (S.rev !== c.rev || ink) {
      const p = S.pending?.from === S.rev && S.pending.to === c.rev ? S.pending : null;
      const delta = p || c.delta;
      const contiguous = delta?.from === S.rev;
      S.pending = null;
      if (!contiguous && !(ink && (rebound || S.rev === c.rev))) return build(st, c, active, transient);
      let changed;
      if (mode === "prints") {
        changed = [];
        for (const [i, p] of c.prints) if (S.prints.get(i) !== p) { S.prints.set(i, p); changed.push(i); }
      } else {
        changed = contiguous ? p ? p.changed.values() : delta.changed : [];
        if (ink) {
          // The journal still accounts for screen-only content. Add the physical
          // owners from the committed view, including edits to their definitions.
          const items = new Set(changed);
          for (const owner of ink.owners) {
            const id=projectedId(c,owner);
            if(id==null)continue;
            const item=c.byId.get(id);
            if(item)items.add(item);else kill(S,id);
          }
          changed = items;
        }
      }
      S.rev = c.rev; S.cache = c; S.lib = c.lib; S.defs = c.defs; S.byId = c.byId; S.viewItems = null;
      // An object put in place of another under its id takes over its slots (replace), as an edit in place does.
      let again = null;
      for (const {id, item} of contiguous ? p ? p.removed.values() : delta.removed : []) {
        again ??= new Set(Array.from(changed = Array.from(changed), i => i.id));
        if (!again.has(id)) kill(S, id);
        S.prints?.delete(item);
        S.textItems.delete(item);
        n++;
      }
      let effective = S.geometry;
      if (transient && effective) {
        changed = Array.from(changed);
        const edits = c.panel ? [] : changed.filter(i=>i.kind==="track").map(value=>({kind:"item",value,owner:sourceOwner(c,value.id)}));
        if(c.panel)effective=null;
        if (edits.length) {
          try { effective = G.WaffleResolvedGeometry.preview(effective,edits); }
          catch (error) { if (error.code !== "STALE_GEOMETRY") throw error; effective = null; }
        }
      }
      for (const i of changed) {
        if (twoD(i)) S.textItems.add(i); else S.textItems.delete(i);
        if (c.boxes.has(i)) replace(S, i, !delta?.appendOnly, effective); else if (again?.has(i.id)) kill(S, i.id);
        n++;
      }
    }
    // Pad and via stacks show the active layer's land. The first scene can
    // predate the idle-loaded via stack resolver.
    if (S.active !== active || stackChanged) {
      S.active=active;S.stackDisplay=stackDisplay;
      if(stackChanged)S.stackEpoch++;
      for (const i of [...S.dep.values()]) { replace(S, i); n++; }
    }
    reorder(S);
    let dead = 0, total = 0;
    for (const b of bufs(S)) { dead += b.dead; total += b.n; }
    if (dead > 4096 && dead * 2 > total) return build(st, c, active, transient);
    st.stats.updates++; st.stats.updateMs = now() - t; st.stats.updated = n;
    return S;
  }
  // Per-slot state and net colour: -1 hidden (dead, or hidden by the router's preview), 1 selected or on the
  // highlighted net, 0 otherwise; the colour index of the net's colour (Nets panel, F5) for tracks, polygons
  // and connection lines.
  // Objects absent from this frame: the router's preview hides the copper it replaces, and a
  // collaborator's edit that is still animating (opts.hide: item objects, collab-object-motion.js)
  // stays off the board until its overlay lands. Both are ids here.
  const goneCache = new WeakMap();
  function goneIds(opts) {
    if (!opts.hide?.size) return opts.routePreview?.hidden;
    let ids = goneCache.get(opts);
    if (!ids) goneCache.set(opts, ids = [...(opts.routePreview?.hidden || []), ...[...opts.hide].map(i => i.id)]);
    return ids;
  }
  const EMPTY_SET = new Set();
  const selTokens = new WeakMap();
  let nextSelToken = 1;
  // O(1) stamp for large selection sets (editor.js replaces the Set on every selection change);
  // small sets keep exact element identity so callers passing fresh equal Sets match too.
  function selectionToken(opts) {
    const sel = opts.selected ?? "", ids = opts.selectedIds;
    if (!ids?.size) return sel === "" ? "" : "s:" + sel;
    if (ids.size <= 32) return sel + "|" + [...ids].join("\u0001");
    let tok = selTokens.get(ids);
    if (!tok) selTokens.set(ids, tok = nextSelToken++);
    return sel + "#" + tok + ":" + ids.size;
  }
  function states(S, opts, tint) {
    const ids = opts.selectedIds, hidden = goneIds(opts), sel = opts.selected;
    const rest = (opts.highlight || "") + "|" + (hidden?.length ? hidden.join(",") : "") + "|" + tint.key;
    const idsSize = ids?.size || 0;
    if (rest === S.stKey && S.stSel && idsSize > 64 && S.stIdsRef === ids && S.stIdsSize === idsSize && S.stPrimary === sel && !S.fresh.length) return 0;
    // A selection change recomputes only the slots of objects whose selection changed whenever fewer
    // than half the board's objects flipped; highlight, router hidden items or net colours scan all slots.
    let ranges = null, nextSel = S.stSel;
    if (rest === S.stKey && S.stSel) {
      const prev = S.stSel, changed = [];
      if (idsSize) for (const id of ids) if (!prev.has(id)) changed.push(id);
      if (sel != null && !ids?.has(sel) && !prev.has(sel)) changed.push(sel);
      for (const id of prev) if (!(id === sel || ids?.has(id))) changed.push(id);
      if (!changed.length && !S.fresh.length) {
        S.stIdsRef = ids || null; S.stIdsSize = idsSize; S.stPrimary = sel;
        return 0;
      }
      if (!changed.length || changed.length * 2 <= S.recs.size) {
        ranges = S.fresh.slice();
        for (const id of changed) for (const r of S.recs.get(id) || []) ranges.push(r);
      }
      if (changed.length) {
        nextSel = idsSize || sel != null ? new Set(ids || []) : EMPTY_SET;
        if (sel != null && nextSel !== EMPTY_SET) nextSel.add(sel);
      }
    } else {
      nextSel = idsSize || sel != null ? new Set(ids || []) : EMPTY_SET;
      if (sel != null && nextSel !== EMPTY_SET) nextSel.add(sel);
    }
    S.stKey = rest; S.stSel = nextSel; S.stIdsRef = ids || null; S.stIdsSize = idsSize; S.stPrimary = sel;
    const hi = opts.highlight ? S.nets.get(opts.highlight) ?? -2 : -2, gone = hidden?.length ? new Set(hidden) : null;
    const tn = tint.byNet, names = S.netNames;
    let visited = 0;
    for (const [b, s0, n0] of ranges || [...bufs(S)].map(b => [b, 0, b.n])) {
      const own = b.own, st = b.st, net = b.net, tb = tn && b.tint;
      visited += n0;
      for (let s = s0; s < s0 + n0; s++) {
        const o = own[s];
        const v = !o ? -1 : o.id == null ? (net[s] === hi ? 1 : 0) : gone?.has(o.id) ? -1 : (o.id === sel || ids?.has(o.id) || net[s] === hi) ? 1 : 0;
        const t = tb && o && net[s] && (tb === 2 || o.kind === "track" || o.kind === "polygon") ? tn.get(names[net[s]]) || 0 : 0;
        if (st[2 * s] !== v || st[2 * s + 1] !== t) { st[2 * s] = v; st[2 * s + 1] = t; mark(b, s); }
      }
    }
    S.fresh.length = 0;
    return visited;
  }

  // ------------------------------------------------------------------ pours, outline, connection lines
  // Each ring contributes n - 2 triangles to the even-odd stencil. Interior
  // diagonals cancel in pairs. Joining nearby vertices first on long contours
  // avoids repeatedly shading the area between distant edges and one anchor.
  // For each ring, on which side of its direction the even-odd interior of all the rings lies: 1 on the left
  // (of a to b: -dy, dx), -1 on the right, 0 for a ring with no area or a coordinate that is not a number. A
  // ring may be an outline, a hole, or an island in a hole or outside the first ring, and may run either way,
  // so its side is read from the fill itself: a point just off the middle of its longest edge is tested
  // against every ring. Edges are indexed by horizontal bands, as many as keep the index near two entries an
  // edge, so a test reads about the edges a horizontal line crosses and a region with thousands of holes takes
  // about as long as reading its vertices.
  function edgeCrosses(x, y, ax, ay, bx, by) {
    if ((ay > y) !== (by > y)) {
      if (ax > x && bx > x) return 1;
      if ((ax > x || bx > x) && x < ax + (y - ay) * (bx - ax) / (by - ay)) return 1;
    }
    return 0;
  }
  function pointInRing(r, x, y) {
    let odd = 0;
    const n = r.length;
    let ax = r[n - 2], ay = r[n - 1];
    for (let j = 0; j < n; j += 2) {
      const bx = r[j], by = r[j + 1];
      odd ^= edgeCrosses(x, y, ax, ay, bx, by);
      ax = bx; ay = by;
    }
    return odd;
  }
  function pointInRingPair(r, lx, ly, rx, ry) {
    let lo = 0, ro = 0;
    const n = r.length;
    let ax = r[n - 2], ay = r[n - 1];
    for (let j = 0; j < n; j += 2) {
      const bx = r[j], by = r[j + 1];
      lo ^= edgeCrosses(lx, ly, ax, ay, bx, by);
      ro ^= edgeCrosses(rx, ry, ax, ay, bx, by);
      ax = bx; ay = by;
    }
    return lo | (ro << 1);
  }
  function testRingBanded(r, y0, y1, hits, lx, ly, rx, ry, leftOdd, rightOdd) {
    const n = r.length;
    let rise = 0, py = r[n - 1];
    for (let j = 1; j < n; j += 2) { const y = r[j]; rise += Math.abs(y - py); py = y; }
    const B = Math.max(1, Math.min(1 << 16, Math.ceil((n >> 1) * (y1 - y0) / rise)));
    const invStep = B / (y1 - y0), first = new Int32Array(B + 1);
    let ya = r[n - 1];
    for (let j = 0; j < n; j += 2) {
      const yb = r[j + 1];
      if (ya !== yb) {
        const lo = ya < yb ? ya : yb, hi = ya < yb ? yb : ya;
        let b0 = Math.floor((lo - y0) * invStep); if (b0 < 0) b0 = 0; else if (b0 >= B) b0 = B - 1;
        let b1 = Math.floor((hi - y0) * invStep); if (b1 < 0) b1 = 0; else if (b1 >= B) b1 = B - 1;
        for (let b = b0; b <= b1; b++) first[b + 1]++;
      }
      ya = yb;
    }
    for (let b = 0; b < B; b++) first[b + 1] += first[b];
    const at = new Int32Array(first[B]), fill = first.slice(0, B);
    ya = r[n - 1];
    for (let j = 0; j < n; j += 2) {
      const yb = r[j + 1];
      if (ya !== yb) {
        const lo = ya < yb ? ya : yb, hi = ya < yb ? yb : ya;
        let b0 = Math.floor((lo - y0) * invStep); if (b0 < 0) b0 = 0; else if (b0 >= B) b0 = B - 1;
        let b1 = Math.floor((hi - y0) * invStep); if (b1 < 0) b1 = 0; else if (b1 >= B) b1 = B - 1;
        const prevJ = j === 0 ? n - 2 : j - 2;
        for (let b = b0; b <= b1; b++) at[fill[b]++] = prevJ;
      }
      ya = yb;
    }
    for (let h = 0; h < hits.length; h++) {
      const code = hits[h], i = code >> 2;
      if ((code & 3) === 3) {
        const xL = lx[i], yL = ly[i], xR = rx[i], yR = ry[i];
        let bL = Math.floor((yL - y0) * invStep); if (bL < 0) bL = 0; else if (bL >= B) bL = B - 1;
        let bR = Math.floor((yR - y0) * invStep); if (bR < 0) bR = 0; else if (bR >= B) bR = B - 1;
        if (bL === bR) {
          let lo = 0, ro = 0;
          for (let o = first[bL], oe = first[bL + 1]; o < oe; o++) {
            const j = at[o], k = j + 2 < n ? j + 2 : 0, ax = r[j], ay = r[j + 1], bx = r[k], by = r[k + 1];
            lo ^= edgeCrosses(xL, yL, ax, ay, bx, by);
            ro ^= edgeCrosses(xR, yR, ax, ay, bx, by);
          }
          leftOdd[i] ^= lo; rightOdd[i] ^= ro;
          continue;
        }
      }
      if (code & 1) {
        const x = lx[i], y = ly[i];
        let b = Math.floor((y - y0) * invStep); if (b < 0) b = 0; else if (b >= B) b = B - 1;
        let odd = 0;
        for (let o = first[b], oe = first[b + 1]; o < oe; o++) {
          const j = at[o], k = j + 2 < n ? j + 2 : 0;
          odd ^= edgeCrosses(x, y, r[j], r[j + 1], r[k], r[k + 1]);
        }
        leftOdd[i] ^= odd;
      }
      if (code & 2) {
        const x = rx[i], y = ry[i];
        let b = Math.floor((y - y0) * invStep); if (b < 0) b = 0; else if (b >= B) b = B - 1;
        let odd = 0;
        for (let o = first[b], oe = first[b + 1]; o < oe; o++) {
          const j = at[o], k = j + 2 < n ? j + 2 : 0;
          odd ^= edgeCrosses(x, y, r[j], r[j + 1], r[k], r[k + 1]);
        }
        rightOdd[i] ^= odd;
      }
    }
  }
  function ringSides(rings) {
    const M = rings.length, sides = new Int8Array(M);
    if (!M) return sides;
    // Pass 1: validate rings, compute per-ring bbox and longest-edge midpoint + normal test pair.
    // Any closed ring whose bbox does not contain (x, y) contributes an even number of horizontal ray
    // crossings (0 mod 2), so each ring only needs to test query points falling inside its own bbox.
    const ok = new Uint8Array(M);
    const minX = new Float64Array(M), minY = new Float64Array(M);
    const maxX = new Float64Array(M), maxY = new Float64Array(M);
    const mx = new Float64Array(M), my = new Float64Array(M);
    const lx = new Float64Array(M), ly = new Float64Array(M);
    const rx = new Float64Array(M), ry = new Float64Array(M);
    let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity, valid = 0;
    for (let i = 0; i < M; i++) {
      const r = rings[i], n = r.length;
      if (n < 6) continue;
      let x0 = r[0], y0 = r[1], x1 = x0, y1 = y0;
      if (!Number.isFinite(x0) || !Number.isFinite(y0)) continue;
      let best = 0, bj = -1, finite = true;
      let px = x0, py = y0;
      for (let j = 2; j < n; j += 2) {
        const ax = r[j], ay = r[j + 1];
        if (!Number.isFinite(ax) || !Number.isFinite(ay)) { finite = false; break; }
        if (ax < x0) x0 = ax; if (ax > x1) x1 = ax;
        if (ay < y0) y0 = ay; if (ay > y1) y1 = ay;
        const dx = ax - px, dy = ay - py, d = dx * dx + dy * dy;
        if (d > best) { best = d; bj = j - 2; }
        px = ax; py = ay;
      }
      if (!finite) continue;
      {
        const dx = r[0] - px, dy = r[1] - py, d = dx * dx + dy * dy;
        if (d > best) { best = d; bj = n - 2; }
      }
      ok[i] = 1;
      minX[i] = x0; minY[i] = y0; maxX[i] = x1; maxY[i] = y1;
      if (x0 < gx0) gx0 = x0; if (x1 > gx1) gx1 = x1;
      if (y0 < gy0) gy0 = y0; if (y1 > gy1) gy1 = y1;
      if (bj >= 0) {
        // A tenth of a micrometre: under any copper width or clearance, over the coordinates' rounding.
        const k = bj + 2 < n ? bj + 2 : 0;
        const ax = r[bj], ay = r[bj + 1], dx = r[k] - ax, dy = r[k + 1] - ay;
        const e = 1e-4 / Math.sqrt(best), cx = (ax + r[k]) * .5, cy = (ay + r[k + 1]) * .5;
        mx[i] = cx; my[i] = cy;
        lx[i] = cx - dy * e; ly[i] = cy + dx * e;
        rx[i] = cx + dy * e; ry[i] = cy - dx * e;
        ok[i] = 2;
      }
      valid++;
    }
    if (!valid || !(gy1 > gy0)) return sides;
    if (valid === 1) {
      for (let i = 0; i < M; i++) {
        if (ok[i] !== 2) continue;
        const r = rings[i];
        const L = ly[i] >= gy0 && ly[i] <= gy1 ? pointInRing(r, lx[i], ly[i]) : 0;
        const R = ry[i] >= gy0 && ry[i] <= gy1 ? pointInRing(r, rx[i], ry[i]) : 0;
        sides[i] = L === R ? 0 : L ? 1 : -1;
      }
      return sides;
    }
    const grid = Math.max(1, Math.min(64, Math.ceil(Math.sqrt(valid))));
    const spanX = gx1 - gx0, spanY = gy1 - gy0;
    const invX = spanX > 0 ? grid / spanX : 0, invY = spanY > 0 ? grid / spanY : 0;
    const cells = grid * grid, head = new Int32Array(cells + 1), cellOf = new Int32Array(M);
    for (let i = 0; i < M; i++) {
      if (ok[i] !== 2) continue;
      let cx = Math.floor((mx[i] - gx0) * invX); if (cx < 0) cx = 0; else if (cx >= grid) cx = grid - 1;
      let cy = Math.floor((my[i] - gy0) * invY); if (cy < 0) cy = 0; else if (cy >= grid) cy = grid - 1;
      const c = cy * grid + cx;
      cellOf[i] = c; head[c + 1]++;
    }
    for (let c = 0; c < cells; c++) head[c + 1] += head[c];
    const pts = new Int32Array(head[cells]), fill = head.slice(0, cells);
    for (let i = 0; i < M; i++) if (ok[i] === 2) pts[fill[cellOf[i]]++] = i;

    const leftOdd = new Uint8Array(M), rightOdd = new Uint8Array(M), hits = [];
    for (let j = 0; j < M; j++) {
      if (!ok[j]) continue;
      const x0 = minX[j], y0 = minY[j], x1 = maxX[j], y1 = maxY[j];
      if (!(y1 > y0)) continue;
      const tol = 1e-9 * Math.max(1, Math.abs(x0), Math.abs(x1)), pad = 1e-4 + tol + 1e-9;
      let cx0 = Math.floor((x0 - pad - gx0) * invX); if (cx0 < 0) cx0 = 0; else if (cx0 >= grid) cx0 = grid - 1;
      let cx1 = Math.floor((x1 + pad - gx0) * invX); if (cx1 < 0) cx1 = 0; else if (cx1 >= grid) cx1 = grid - 1;
      let cy0 = Math.floor((y0 - pad - gy0) * invY); if (cy0 < 0) cy0 = 0; else if (cy0 >= grid) cy0 = grid - 1;
      let cy1 = Math.floor((y1 + pad - gy0) * invY); if (cy1 < 0) cy1 = 0; else if (cy1 >= grid) cy1 = grid - 1;
      const xLo = x0 - tol, xHi = x1 + tol;
      hits.length = 0;
      for (let cy = cy0; cy <= cy1; cy++) {
        const row = cy * grid;
        for (let cx = cx0; cx <= cx1; cx++) {
          const c = row + cx;
          for (let p = head[c], pe = head[c + 1]; p < pe; p++) {
            const i = pts[p];
            const inL = ly[i] >= y0 && ly[i] <= y1 && lx[i] >= xLo && lx[i] <= xHi;
            const inR = ry[i] >= y0 && ry[i] <= y1 && rx[i] >= xLo && rx[i] <= xHi;
            if (inL || inR) hits.push((i << 2) | (inL ? 1 : 0) | (inR ? 2 : 0));
          }
        }
      }
      if (!hits.length) continue;
      const r = rings[j];
      if (r.length >= 128 && hits.length >= 16) testRingBanded(r, y0, y1, hits, lx, ly, rx, ry, leftOdd, rightOdd);
      else {
        for (let h = 0; h < hits.length; h++) {
          const code = hits[h], i = code >> 2;
          if ((code & 3) === 3) {
            const p = pointInRingPair(r, lx[i], ly[i], rx[i], ry[i]);
            leftOdd[i] ^= p & 1; rightOdd[i] ^= p >> 1;
          } else if (code & 1) leftOdd[i] ^= pointInRing(r, lx[i], ly[i]);
          else rightOdd[i] ^= pointInRing(r, rx[i], ry[i]);
        }
      }
    }
    for (let i = 0; i < M; i++) {
      if (ok[i] !== 2) continue;
      const L = ly[i] >= gy0 && ly[i] <= gy1 ? leftOdd[i] : 0;
      const R = ry[i] >= gy0 && ry[i] <= gy1 ? rightOdd[i] : 0;
      sides[i] = L === R ? 0 : L ? 1 : -1;
    }
    return sides;
  }
  // edges: also keep each ring's closing vertex and its side (ringSides), so the same vertices draw as edge
  // instances (areaFill).
  function fanData(rings, edges = false) {
    let verts = 0, tris = 0;
    const extra = edges ? 1 : 0;
    for (let i = 0; i < rings.length; i++) { const n = rings[i].length >> 1; verts += n + extra; if (n >= 3) tris += n - 2; }
    // A vertex is x, y and, with edges, its ring's side as a third float: one buffer for a region, every
    // attribute a float at a stride of twelve bytes.
    const S = edges ? 3 : 2, v = new Float32Array((verts + 4) * S);
    // In WebGL2 the all-ones index restarts a primitive, so 65534 is the last usable short index.
    const ix = verts <= 65535 ? new Uint16Array(tris * 3) : new Uint32Array(tris * 3);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const sides = edges ? ringSides(rings) : null;
    let base = 0, k = 0;
    for (let ring = 0; ring < rings.length; ring++) {
      const r = rings[ring], n = r.length >> 1;
      let finite = true, o = base * S;
      if (edges) {
        const side = sides[ring];
        for (let j = 0, p = 0; j < n; j++, p += 2, o += 3) {
          v[o] = r[p]; v[o + 1] = r[p + 1]; v[o + 2] = side;
          const x = v[o], y = v[o + 1];
          if (!Number.isFinite(x) || !Number.isFinite(y)) { finite = false; continue; }
          if (x < left) left = x; if (y < top) top = y; if (x > right) right = x; if (y > bottom) bottom = y;
        }
        // The closing vertex has no side: the edge from it to the next ring's first vertex draws nothing.
        v[o] = v[base * 3]; v[o + 1] = v[base * 3 + 1];
      } else {
        for (let j = 0, p = 0; j < n; j++, p += 2, o += 2) {
          v[o] = r[p]; v[o + 1] = r[p + 1];
          const x = v[o], y = v[o + 1];
          if (!Number.isFinite(x) || !Number.isFinite(y)) { finite = false; continue; }
          if (x < left) left = x; if (y < top) top = y; if (x > right) right = x; if (y > bottom) bottom = y;
        }
      }
      if (n < 32 || !finite) {
        for (let j = 1; j + 1 < n; j++) { ix[k++] = base; ix[k++] = base + j; ix[k++] = base + j + 1; }
      } else {
        const last = n - 1;
        for (let stride = 1; stride < last; stride *= 2) {
          for (let j = 0; j + stride < last; j += 2 * stride) {
            ix[k++] = base + j;
            ix[k++] = base + j + stride;
            ix[k++] = base + Math.min(last, j + 2 * stride);
          }
        }
      }
      base += n + extra;
    }
    // Strictly enclose the indexed vertices, including at Float32 rounding and raster sample boundaries.
    const margin = Math.max(.25, Math.abs(left) * 1e-6, Math.abs(top) * 1e-6, Math.abs(right) * 1e-6, Math.abs(bottom) * 1e-6);
    const l0 = left - margin, t0 = top - margin, r0 = right + margin, b0 = bottom + margin;
    let co = verts * S;
    v[co] = l0; v[co + 1] = t0; co += S;
    v[co] = r0; v[co + 1] = t0; co += S;
    v[co] = l0; v[co + 1] = b0; co += S;
    v[co] = r0; v[co + 1] = b0;
    return {S, v, ix, verts, k};
  }
  function fanOf(gl, rings, edges = false) {
    const {S, v, ix, verts, k} = fanData(rings, edges);
    const vao = gl.createVertexArray(), vb = gl.createBuffer(), ib = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, S * 4, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
    let evao = null;
    if (edges) {
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
      // Instance j is the edge from vertex j to vertex j + 1 of the same buffer, with vertex j's side.
      evao = gl.createVertexArray(); gl.bindVertexArray(evao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      for (const [loc, size, offset] of [[0, 2, 0], [1, 2, 12], [2, 1, 8]]) {
        gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 12, offset); gl.vertexAttribDivisor(loc, 1);
      }
    }
    gl.bindVertexArray(null);
    return {vao, vb, ib, evao, vBase: 0, indexByteOffset: 0, edges: edges ? Math.max(0, verts - 1) : 0, count: k, cover: verts,
      indexType: ix.BYTES_PER_ELEMENT === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, bytes: v.byteLength + ix.byteLength};
  }
  // Pack small and medium pour regions into shared GPU vertex/index slabs (<= 65534 vertices each so all
  // indices stay 16-bit). This cuts hundreds of per-pour D3D11/ANGLE buffer allocations down to a handful.
  const POUR_SLAB_MAX_VERTS = 65534, POUR_SLAB_MAX_INDICES = 196608;
  function growArrayBuffer(gl, buf, oldBytes, newBytes, usage) {
    if (oldBytes > 0) {
      const tmp = gl.createBuffer();
      gl.bindBuffer(gl.COPY_READ_BUFFER, buf);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, tmp);
      gl.bufferData(gl.COPY_WRITE_BUFFER, oldBytes, gl.STREAM_COPY);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, oldBytes);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, buf);
      gl.bufferData(gl.COPY_WRITE_BUFFER, newBytes, usage);
      gl.bindBuffer(gl.COPY_READ_BUFFER, tmp);
      gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, oldBytes);
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
      gl.deleteBuffer(tmp);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, newBytes, usage);
    }
  }
  function createPourSlab(st, edges, key) {
    const gl = st.gl, S = edges ? 3 : 2;
    const vao = gl.createVertexArray(), vb = gl.createBuffer(), ib = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, S * 4, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    let evao = null;
    if (edges) {
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
      evao = gl.createVertexArray(); gl.bindVertexArray(evao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      for (const [loc, size, offset] of [[0, 2, 0], [1, 2, 12], [2, 1, 8]]) {
        gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 12, offset); gl.vertexAttribDivisor(loc, 1);
      }
    }
    gl.bindVertexArray(null);
    const slab = {edges, key, stride: S, vao, vb, ib, evao, vUsed: 0, vCap: 0, iUsed: 0, iCap: 0, ixCpu: null, liveFans: 0, bytes: 0, edgeBase: 0};
    (st.pourSlabs ||= new Set()).add(slab);
    return slab;
  }
  function sealPourSlab(st, key) {
    const open = st.openSlab;
    if (!open) return;
    if (key === undefined) {
      for (const slab of open.values()) slab.ixCpu = null;
      open.clear();
    } else {
      const slab = open.get(key);
      if (slab) { slab.ixCpu = null; open.delete(key); }
    }
  }
  function freePourSlab(st, slab) {
    if (!slab || !st.pourSlabs?.has(slab)) return;
    st.pourSlabs.delete(slab);
    if (st.openSlab?.get(slab.key) === slab) st.openSlab.delete(slab.key);
    slab.ixCpu = null;
    freeFan(st.gl, slab);
    st.stats.pourBytes -= slab.bytes;
    slab.bytes = 0;
  }
  // bucket separates slabs by lifetime (e.g. stored level -1 vs each display LOD level L >= 0) so freeing
  // transient LOD alternates or repoured regions releases their slabs even while base pours stay live.
  function slabFanOf(st, rings, edges, bucket = -1) {
    const gl = st.gl, {S, v, ix, verts, k} = fanData(rings, edges);
    const needV = verts + 4;
    if (needV > POUR_SLAB_MAX_VERTS || k > POUR_SLAB_MAX_INDICES || ix.BYTES_PER_ELEMENT !== 2) {
      const f = fanOf(gl, rings, edges);
      st.stats.pourBytes += f.bytes;
      return f;
    }
    const key = (edges ? 1 : 0) + ":" + bucket;
    const open = st.openSlab ||= new Map();
    let slab = open.get(key);
    if (!slab || slab.vUsed + needV > POUR_SLAB_MAX_VERTS || slab.iUsed + k > POUR_SLAB_MAX_INDICES) {
      if (slab) slab.ixCpu = null; // Seal previous open slab: drop its temporary CPU index copy.
      slab = createPourSlab(st, edges, key);
      open.set(key, slab);
    }
    const vBase = slab.vUsed, iBase = slab.iUsed;
    const strideBytes = S * 4;
    gl.bindVertexArray(null);
    if (vBase + needV > slab.vCap) {
      let nextCap = slab.vCap || 2048;
      while (nextCap < vBase + needV) nextCap = Math.min(POUR_SLAB_MAX_VERTS, nextCap * 2);
      growArrayBuffer(gl, slab.vb, slab.vCap * strideBytes, nextCap * strideBytes, gl.DYNAMIC_DRAW);
      slab.vCap = nextCap;
    }
    if (vBase > 0) for (let j = 0; j < k; j++) ix[j] += vBase;
    gl.bindBuffer(gl.ARRAY_BUFFER, slab.vb);
    gl.bufferSubData(gl.ARRAY_BUFFER, vBase * strideBytes, v);
    if (iBase + k > slab.iCap) {
      // WebGL2 forbids binding an ELEMENT_ARRAY_BUFFER to COPY_READ/COPY_WRITE; keep ixCpu only while open.
      let nextCap = slab.iCap || 6144;
      while (nextCap < iBase + k) nextCap = Math.min(POUR_SLAB_MAX_INDICES, nextCap * 2);
      const nextIx = new Uint16Array(nextCap);
      if (slab.ixCpu) nextIx.set(slab.ixCpu.subarray(0, iBase));
      if (k > 0) nextIx.set(ix, iBase);
      slab.ixCpu = nextIx;
      slab.iCap = nextCap;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, slab.ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, nextIx, gl.DYNAMIC_DRAW);
    } else if (k > 0) {
      if (slab.ixCpu) slab.ixCpu.set(ix, iBase);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, slab.ib);
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, iBase * 2, ix);
    }
    slab.vUsed = vBase + needV;
    slab.iUsed = iBase + k;
    slab.liveFans++;
    const nextBytes = slab.vCap * strideBytes + slab.iCap * 2;
    st.stats.pourBytes += nextBytes - slab.bytes;
    slab.bytes = nextBytes;
    return {slab, vao: slab.vao, vb: slab.vb, ib: slab.ib, evao: slab.evao, vBase, indexByteOffset: iBase * 2,
      edges: edges ? Math.max(0, verts - 1) : 0, count: k, cover: vBase + verts,
      indexType: gl.UNSIGNED_SHORT, bytes: v.byteLength + ix.byteLength};
  }
  const freeFan = (gl, f) => {
    if (!f) return;
    gl.deleteVertexArray(f.vao); gl.deleteBuffer(f.vb); gl.deleteBuffer(f.ib);
    if (f.evao) gl.deleteVertexArray(f.evao);
  };
  function freePourFan(st, fan) {
    if (!fan) return;
    if (fan.slab) {
      if (--fan.slab.liveFans <= 0) freePourSlab(st, fan.slab);
    } else {
      freeFan(st.gl, fan);
      st.stats.pourBytes -= fan.bytes;
    }
  }
  function takePourAlternate(st, region) {
    const alternate = st.pourAlternates.get(region);
    if (!alternate) return null;
    st.pourAlternates.delete(region);
    st.stats.pourCacheBytes -= alternate.fan.bytes;
    return alternate;
  }
  function trimPourAlternates(st, limit) {
    while (st.stats.pourCacheBytes > limit) {
      const oldest = st.pourAlternates.keys().next().value;
      freePourFan(st, takePourAlternate(st, oldest).fan);
    }
  }
  function cachePourAlternate(st, region, entry) {
    freePourFan(st, takePourAlternate(st, region)?.fan);
    if (!entry.fan) return;
    if (entry.fan.bytes > POUR_ALTERNATE_BYTES) {
      freePourFan(st, entry.fan);
      return;
    }
    st.pourAlternates.set(region, {level:entry.level, fan:entry.fan, doc:entry.doc || null});
    st.stats.pourCacheBytes += entry.fan.bytes;
    trimPourAlternates(st, POUR_ALTERNATE_BYTES);
  }
  function dropPour(st, region, entry) {
    freePourFan(st, entry.fan);
    freePourFan(st, takePourAlternate(st, region)?.fan);
    st.pours.delete(region);
  }
  // A live pour patch's rings: the tiles it shows and their neighbours (polygon-pour.js patchRegion).
  function patchRings(pt) {
    const g = pt.grid, near = new Set(), out = [];
    for (const t of pt.shown) { const c = t % g.cols, r = (t - c) / g.cols; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const cc = c + dc, rr = r + dr; if (cc >= 0 && rr >= 0 && cc < g.cols && rr < g.rows) near.add(rr * g.cols + cc); } }
    for (const t of near) for (const f of pt.tiles.get(t) || []) out.push(f);
    return out;
  }
  // k: device pixels per mm. A large region fills the 2D path's display LOD rings at this scale
  // (pcb-pours.js lodRingsAt; the stored rings until that level is built), so both renderers draw the
  // same edges. Keep the previous level for a reversal around the threshold, and during a camera
  // gesture keep an already-uploaded fan while its chordal error stays within a few device pixels
  // (settle restores the exact display level once motion stops).
  function swapPourAlternate(st, region, entry, L) {
    const alternate = st.pourAlternates.get(region);
    if (alternate?.level !== L) return null;
    takePourAlternate(st, region);
    cachePourAlternate(st, region, entry);
    st.pours.set(region, {...entry, ...alternate});
    st.stats.pourCacheHits++;
    return alternate.fan;
  }
  function canReusePourDuringGesture(paint, entry, k) {
    if (!entry.fan) return false;
    if (entry.level < 0) return true;
    const lod = paint?.lod;
    if (!lod?.enabled) return false;
    const errPx = lod.errorPx ? lod.errorPx(entry.level, k) : .002 * (2 ** entry.level) * k;
    return errPx <= Math.max(GESTURE_POUR_ERROR_PX, (lod.tolerance ?? .5) * 8);
  }
  function pourFan(st, region, k, deferLod = false) {
    const entry = st.pours.get(region);
    const paint = G.WafflePourPaint;
    const same = entry && entry.data === dataKey(region) && entry.count === region.count && entry.patch === region.patch;
    if (deferLod && same && !region.patch && !fault("pourLodReuse") && canReusePourDuringGesture(paint, entry, k)) {
      const want = paint?.lod?.levelOf ? paint.lod.levelOf(k, region) : -1;
      if (entry.level !== want) {
        const hit = swapPourAlternate(st, region, entry, want);
        if (hit) return hit;
        st.pourLodDeferred = true;
      }
      return entry.fan;
    }
    const lod = region.patch ? null : paint?.lodRingsAt?.(region, k) || null, L = lod ? lod.level : -1;
    if (same && entry.level === L) return entry.fan;
    if (entry) {
      if (same && !region.patch && !fault("pourLodReuse")) {
        const hit = swapPourAlternate(st, region, entry, L);
        if (hit) return hit;
        cachePourAlternate(st, region, entry);
      } else dropPour(st, region, entry);
    }
    const t = now();
    let rings; try { rings = region.patch ? patchRings(region.patch) : lod ? lod.rings : G.WafflePCBPours.contours(region); } catch { rings = null; }
    // Live tile patches are short-lived and replaced frequently: give them standalone fans so they free at once.
    let f = null;
    if (rings?.length) {
      if (region.patch) { f = fanOf(st.gl, rings, false); st.stats.pourBytes += f.bytes; }
      else f = slabFanOf(st, rings, !!st.areaNear, L);
    }
    st.pours.set(region, {fan: f, level: L, data: dataKey(region), count: region.count, patch: region.patch, doc: st.scene?.cache?.doc || st.exact?.doc || null});
    if (f) {
      st.stats.pourMs += now() - t;
      st.stats.pourUploads++; st.stats.pourUploadBytes += f.bytes; st.checkMemory = true;
    }
    return f;
  }
  // Regions no longer on the board (a repour replaced them) give their buffers back.
  function sweepPours(st, list, revision) {
    if (st.pourList === list && st.pourRevision === revision) return;
    st.pourList = list; st.pourRevision = revision;
    const keep = new Set(list || []);
    let dropped = false;
    for (const [r, entry] of st.pours) if (!keep.has(r)) { dropPour(st, r, entry); dropped = true; }
    // Seal open slabs after a repour sweep so newly repoured regions allocate in a fresh slab that frees cleanly.
    if (dropped) sealPourSlab(st);
  }
  // What a cached fan or bound of a region was made from (the pour engine's key for its data, no text).
  const dataKey = r => G.WafflePCBPours.dataKey?.(r) ?? r.data;
  // WKWebView restores a band of a canvas faster than the whole of it (restorePixels).
  const ua = G.navigator?.userAgent || "";
  const READBACK = /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua);
  function outline(st, doc, c) {
    const S = st.scene;
    if (S.outline && S.docSig === c.docSig) return S.outline;
    freeFan(st.gl, S.outline);
    const B = G.WaffleBoardShape, profile = doc.boardShape?.cutoutRegions && B?.screenProfile(doc);
    const holes = profile?.cutoutRegions ? B.profileContours(profile).slice(1).map(c => B.flattenContour(c)) : B?.holes(doc);
    const rings = [doc.outline, ...(holes || [])].filter(r => r?.length >= 3);
    S.outline = fanOf(st.gl, rings.map(r => Float64Array.from(r.flat())));
    S.docSig = c.docSig;
    const e = S.edge; clear(e);
    for (const r of rings) for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length]; push(e, [p[0], p[1], q[0], q[1], 0, 1.25, 0, 0], EDGE, 0); }
    if (e.glCap) e.glCap = 0;
    return S.outline;
  }
  function airwires(S, result, tint) {
    // The same wires as the last result's (a list that stands while no wire changed) are in the buffer already.
    if (S.airRes?.airwires === result?.airwires && S.airTint === tint.key) { S.airRes = result; return; }
    S.airRes = result; S.airTint = tint.key; S.airGroups = null;
    // (The lines go to the GPU buffer they had, by bufferSubData: a new allocation each time they change would
    // also ask for a driver memory check, a wait on the GPU, after every edit that moves a connection.)
    // Diff in place against existing slots so a local edit that moves a few connections only uploads and
    // refreshes state for the changed slots instead of re-sending all airwires.
    const b = S.air, wires = result?.airwires || [], colours = tint.byNet;
    const prevN = b.n, count = wires.length;
    if (count > b.cap) growBuffer(b, count);
    const f = b.f, own = b.own, nets = b.net, st = b.st;
    let slot = 0, runStart = -1, runEnd = -1;
    const flushFresh = () => {
      if (runStart >= 0) { S.fresh.push([b, runStart, runEnd - runStart]); runStart = -1; }
    };
    const writeWire = w => {
      const s = slot++, o = s * 8;
      const ax = Math.fround(w.from[0]), ay = Math.fround(w.from[1]);
      const bx = Math.fround(w.to[0]), by = Math.fround(w.to[1]);
      const net = netOf(S, w.net);
      if (s < prevN && own[s] === EDGE && nets[s] === net &&
          f[o] === ax && f[o + 1] === ay && f[o + 2] === bx && f[o + 3] === by) return;
      f[o] = ax; f[o + 1] = ay; f[o + 2] = bx; f[o + 3] = by;
      f[o + 4] = 0; f[o + 5] = 1; f[o + 6] = 0; f[o + 7] = 1;
      own[s] = EDGE; nets[s] = net;
      if (s >= prevN) { st[2 * s] = 0; st[2 * s + 1] = 0; mark(b, s); }
      if (s < b.lo) b.lo = s; if (s > b.hi) b.hi = s;
      if (runStart < 0) { runStart = s; runEnd = s + 1; }
      else if (runEnd === s) runEnd = s + 1;
      else { S.fresh.push([b, runStart, runEnd - runStart]); runStart = s; runEnd = s + 1; }
    };
    if (colours && !fault("wireTintOrder")) {
      const groups = new Map(), ranges = new Map();
      for (let i = 0; i < count; i++) {
        const w = wires[i], colour = colours.get(w.net);
        if (!colour) { writeWire(w); continue; }
        let g = groups.get(colour);
        if (!g) groups.set(colour, g = []);
        g.push(w);
      }
      const plain = slot;
      for (const [colour, group] of groups) {
        const first = slot;
        for (let i = 0; i < group.length; i++) writeWire(group[i]);
        ranges.set(colour, {first, end: slot});
      }
      S.airGroups = {plain, ranges};
    } else {
      for (let i = 0; i < count; i++) writeWire(wires[i]);
    }
    flushFresh();
    for (let s = slot; s < prevN; s++) own[s] = null;
    b.n = slot; b.dead = 0;
    if (b.hi >= slot) b.hi = slot - 1;
    if (b.hi < b.lo) { b.lo = Infinity; b.hi = -1; }
    if (b.shi >= slot) b.shi = slot - 1;
    if (b.shi < b.slo) { b.slo = 0; b.shi = -1; }
    if (b.pages) b.pages.length = 0;
  }
  function* airwireRanges(I, S, colours) {
    const {plain, ranges} = S.airGroups;
    if (plain) yield {first: 0, end: plain};
    if (ranges.size <= 1) { yield* ranges.values(); return; }
    // Canvas paints tint groups in the order their first wire enters the viewport. The
    // retained ranges can be submitted in that order without re-uploading when the camera moves.
    const [x0, y0, x1, y1] = I.artworkViewport(), seen = new Set();
    for (const {from: a, to: b, net} of S.airRes.airwires) {
      const c = colours.get(net);
      if (!c || seen.has(c)) continue;
      if (Math.min(a[0], b[0]) > x1 || Math.max(a[0], b[0]) < x0 || Math.min(a[1], b[1]) > y1 || Math.max(a[1], b[1]) < y0) continue;
      seen.add(c);
      yield ranges.get(c);
      if (seen.size === ranges.size) break;
    }
  }
  // Net colours (opts.netColors: net -> colour) as a palette texture; byNet maps a net to its palette index.
  function tints(st, opts) {
    const m = opts.netColors, T = st.tint;
    if (!m?.size) { T.key = ""; T.byNet = null; T.map = null; return T; }
    if (T.map === m && T.size === m.size) return T;
    const key = [...m].map(([n, c]) => n + "=" + c).join(";");
    T.map = m; T.size = m.size;
    if (key === T.key) return T;
    const gl = st.gl, colours = [], byNet = new Map(), at = new Map();
    for (const [n, c] of m) { let k = at.get(c); if (k == null) { if (colours.length >= 4095) continue; colours.push(c); k = colours.length; at.set(c, k); } byNet.set(n, k); }
    const px = new Uint8Array((colours.length + 1) * 4);
    colours.forEach((c, k) => { const v = rgb(c); px.set(fault("netColor") ? [v[2] * 255, v[0] * 255, v[1] * 255, 255] : [v[0] * 255, v[1] * 255, v[2] * 255, 255], (k + 1) * 4); });
    if (!T.tex) T.tex = gl.createTexture();
    if (px.byteLength > (T.bytes || 0)) st.checkMemory = true;
    T.bytes = px.byteLength;
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, T.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, colours.length + 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0);
    T.key = key; T.byNet = byNet;
    return T;
  }

  // ------------------------------------------------------------------ per view
  function pause(I) {
    cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    cancelSettle(st); cancelDriverMemoryProbe(st); cancelWide(st);
  }
  // The exact frame and its overlay (overlayV holds the overlay's paint closures, which hold the board;
  // ovAt is where it was last scrolled) go together.
  function dropExact(st) {
    st.exact = st.exactV = st.overlayV = st.ovAt = st.redrawBase = st.drawnBaseKey = null;
    st.baseReused = false;
  }
  function hide(I, st = views.get(I)) {
    if (!st) return;
    cancelSettle(st); cancelDriverMemoryProbe(st);
    if (!st.shown) return;
    st.canvas.style.display = "none";
    I.canvas.style.position = st.position;
    releaseOverlayCopy(st); releaseCanvas(st, "overlayWorld"); releaseRevealCopy(st); freeWide(st); releaseCanvas(st, "wideCanvas");
    freeUnion(st);
    if (st.pourAlternates) trimPourAlternates(st, 0);
    dropExact(st);
    st.shown = false;
  }
  function destroy(I) {
    cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    views.delete(I);
    hide(I, st);
    freeViewport(st);
    freeBoard(st);
    const gl = st.gl;
    for (const p of Object.values(st.prog || {})) gl.deleteProgram(p.p);
    if (st.empty) gl.deleteVertexArray(st.empty);
    st.canvas.remove();
    G.WaffleCanvas.resizeBacking(st.canvas,1,1);
    try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
  }
  // Programs and per-context objects; again after a lost context is restored (everything is re-uploaded).
  function init(st) {
    const gl = st.gl, t = now();
    const [maxW, maxH] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxSurface = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    st.maxW = Math.min(maxW,maxSurface); st.maxH = Math.min(maxH,maxSurface);
    st.prog = {};
    for (const key of ["seg", "blob", "tri", "fan"]) st.prog[key] = program(gl, SRC[key]);
    st.empty = gl.createVertexArray(); st.grid = null;
    st.area = null; st.areaNear = areaSupport(gl);
    st.scene = null; st.parked = new Map(); st.pours = new Map(); st.pourAlternates = new Map(); st.pourSlabs = new Set(); st.openSlab = new Map(); st.pourList = null;
    st.union = null; st.unionIdle = 0; st.rects = null; st.wide = null;
    st.tint = {key: "", byNet: null, tex: null, map: null};
    st.glyphs = null;
    st.camFbos = null;
    freeCamCache(gl);
    st.ui = {ring: buffer("blob"), line: buffer("seg"), hFill: buffer("blob"), hOn: buffer("blob"), hLine: buffer("blob"), selOut: buffer("blob"), selIn: buffer("blob")};
    st.uiKey = null; st.backingValid = false; st.checkMemory = true; st.over = st.memoryRetry = null;
    st.drawnBaseKey = null; st.baseReused = false; st.redrawBase = null;
    st.driverOutOfMemory = false; st.driverMemoryPending = false; st.driverMemoryProbe = null; st.driverMemoryEpoch = 0; st.commandEpoch = 0;
    st.stats.setupMs = now() - t; st.stats.pourBytes = 0; st.stats.pourCacheBytes = 0;
  }
  // Whether pours can take their exact area coverage (areaFill): a half-float texture that can be drawn to
  // and blended. Returns how near the reference point an edge may be placed differently by the rasteriser, in
  // pixels (one sub-pixel step and rounding), or 0 where the texture is not available.
  function areaSupport(gl) {
    if (G.__waffleGpuNoArea) return 0; // tests: the stencil fill of a context without the texture
    try {
      if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) return 0;
      const A = areaTarget(gl, 1, 1), ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteTexture(A.tex); gl.deleteFramebuffer(A.fb);
      return ok ? 2 ** -Math.max(4, Math.min(8, gl.getParameter(gl.SUBPIXEL_BITS) || 4)) + 1 / 256 : 0;
    } catch { return 0; }
  }
  function areaTarget(gl, w, h) {
    const tex = gl.createTexture(), fb = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return {tex, fb, w, h};
  }
  // A WebGL2 canvas of its own under the view's 2D canvas, or null.
  function glCanvas(doc, powerPreference, strict, alpha = false) {
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 1;
    canvas.className = "atrium-gpu-board"; canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;pointer-events:none;display:none";
    const gl = canvas.getContext("webgl2", {alpha: !!alpha, antialias: true, stencil: true, depth: false, premultipliedAlpha: true, preserveDrawingBuffer: false,
      powerPreference, failIfMajorPerformanceCaveat: strict});
    return gl ? {canvas, gl} : null;
  }
  // Context loss. A restored context comes back on a fresh canvas: after a GPU process restart
  // (memory pressure, a driver reset) Chrome never composites the canvas whose context was restored
  // again, so the view showed the overlays over an empty board. Every 2D surface the GPU process held
  // (the view's board copies, zoom layers) lost its pixels with it: canvas.js drops them
  // (I.surfacesLost) and the next frame is drawn in full.
  function listen(I, st) {
    const canvas = st.canvas;
    canvas.addEventListener("webglcontextlost", e => {
      if (views.get(I) !== st || st.canvas !== canvas) return;
      e.preventDefault(); st.lost = true; st.losses++; hide(I);
      if (st.losses > MAX_LOSSES) { st.off = "the WebGL context was lost " + st.losses + " times"; }
      I.surfacesLost?.(); G.WaffleCanvasFast?.invalidate(I);
      repaint(I);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (views.get(I) !== st || st.canvas !== canvas || st.off) return;
      st.lost = false;
      st.restoring = true; // A new canvas, programs and buffers are made only when this view renders again.
      repaint(I);
    });
  }
  function replaceCanvas(I, st) {
    const old = st.canvas, made = glCanvas(old.ownerDocument, st.powerPreference, st.strict);
    if (!made) throw Error("no WebGL2 context");
    try { st.gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
    old.replaceWith(made.canvas); G.WaffleCanvas.resizeBacking(old,1,1);
    st.canvas = made.canvas; st.gl = made.gl; st.shown = false; st.place = ""; st.drawnBaseKey = null; st.baseReused = false; st.redrawBase = null;
    listen(I, st);
  }
  function state(I, choice) {
    let st = views.get(I);
    if (st) {
      if (st.lost || st.off) return null;
      if (st.restoring) {
        try { replaceCanvas(I, st); init(st); st.stats.restored++; }
        catch (e) { st.off = "restoring the WebGL context failed: " + (e?.message || e); return null; }
        st.restoring = false;
      }
      return st;
    }
    const doc = G.document, host = I.canvas?.parentNode;
    // A detached/offscreen canvas (e.g. a reference probe) falls back to 2D on its own without disabling WebGL2 globally.
    if (!host || !I.canvas?.isConnected) return null;
    if (!doc || typeof G.WebGL2RenderingContext !== "function") { failed = true; failReason = "WebGL2 is not available"; return null; }
    // Views whose canvas left the page (a closed split pane) give their context back first.
    for (const V of [...views.keys()]) if (!V.canvas?.isConnected) destroy(V);
    if (views.size >= MAX_VIEWS) return null;
    // Automatic asks for a hardware context; Renderer: GPU (or a forced session) takes whatever WebGL2 there is.
    const strict = force !== true && choice?.mode !== "gpu";
    const powerPreference = choice?.powerPreference || "low-power";
    const made = glCanvas(doc, powerPreference, strict);
    if (!made) { failed = true; failReason = "no hardware-accelerated WebGL2 context"; return null; }
    const {canvas, gl} = made;
    host.insertBefore(canvas, I.canvas);
    st = {gl, canvas, powerPreference, strict, position: I.canvas.style.position, shown: false, place: "", lost: false, losses: 0, off: "", lean: false, checkMemory: false,
      stats: {builds: 0, buildMs: 0, updates: 0, updateMs: 0, updated: 0, pourBytes: 0, pourMs: 0, pourUploads: 0, pourUploadBytes: 0,
        pourCacheBytes: 0, pourCacheHits: 0, gridBufferAllocations: 0, driverFenceSubmissions: 0,
        driverMemoryChecks: 0, driverMemoryCheckMs: 0, setupMs: 0, last: null, restored: 0,
        settleWorkMs: 0, wideWorkMs: 0, revealCopies: 0,
        acc: {n: 0, update: 0, gl: 0, overlay: 0, board: 0, gesture: 0}}};
    listen(I, st);
    views.set(I, st);
    try { init(st); }
    catch (e) {
      failed = true; failReason = "the GPU renderer could not start: " + (e?.message || e);
      destroy(I); return null;
    }
    return st;
  }
  // The view (the 2D canvas's device size) is drawn in the bottom-left corner of the board layer's backing.
  // A resizing pane (camera-only frames) keeps a backing that holds it and grows one with room to spare:
  // reallocating a multisampled backing costs about a frame (14 ms for a Retina pane on Apple M5 Pro).
  // A frame at rest trims it to the view. The retained layers stay: a resize is drawn from them like a pan.
  function place(I, st, width, height, resizing) {
    const c = I.canvas, g = st.canvas, W = c.width, H = c.height;
    if (W > g.width || H > g.height || !resizing && (g.width !== W || g.height !== H)) {
      const room = (n, max) => resizing ? Math.min(max, n + (n >> 2)) : n;
      G.WaffleCanvas.resizeBacking(g, room(W, st.maxW), room(H, st.maxH));
      st.backingValid = false;
      st.drawnBaseKey = null;
      st.baseReused = false;
      st.redrawBase = null;
      st.checkMemory = true;
    }
    if (!st.backingValid) {
      if (st.gl.drawingBufferWidth !== g.width || st.gl.drawingBufferHeight !== g.height) return false;
      st.backingValid = true;
    }
    const left = I.placedLeft ?? c.offsetLeft, top = I.placedTop ?? c.offsetTop;
    const key = g.width + "x" + g.height + "/" + W + "x" + H + "/" + width + "x" + height + "/" + left + "," + top;
    if (st.place !== key) {
      // The top layer's pixels (moveOverlay, scrollOverlay) were for the old size.
      if (st.place.split("/")[1] !== W + "x" + H) { releaseOverlayCopy(st); st.ovAt = null; st.drawnBaseKey = null; st.baseReused = false; st.redrawBase = null; }
      st.place = key;
      // In the 2D canvas's own CSS pixels per device pixel: the view's part lies exactly under it, the rest is clipped.
      const kx = width / W, ky = height / H, right = (g.width - W) * kx, above = (g.height - H) * ky;
      g.style.left = left + "px"; g.style.top = top - above + "px"; g.style.width = g.width * kx + "px"; g.style.height = g.height * ky + "px";
      g.style.clipPath = right || above ? "inset(" + above + "px " + right + "px 0 0)" : "";
    }
    if (!st.shown) { g.style.display = "block"; I.canvas.style.position = "relative"; st.shown = true; }
    return true;
  }
  const capBytes = () => (G.__waffleGpuCapMB || CAP_MB) * 1048576;
  // The default backing alone takes at least RGBA. Driver copies, multisampling,
  // and stencil backing may take more than this application estimate.
  const backingBytes = st => st.canvas.width * st.canvas.height * 4;
  const bufferBytes = b => b.glCap * (b.stride + 1) * 4;
  function bytesOf(st) {
    let n = st.stats.pourBytes + (st.grid?.bytes || 0) + (st.rects?.bytes || 0) + (st.tint?.bytes || 0) + (st.glyphs?.bytes || 0) +
      (st.union ? st.union.w * st.union.h * 4 : 0) + (st.area ? st.area.w * st.area.h * 4 : 0);
    for (const b of Object.values(st.ui || {})) n += bufferBytes(b);
    for (const S of [st.scene, ...st.parked.values()]) if (S) {
      for (const b of bufs(S)) n += bufferBytes(b);
      n += S.outline?.bytes || 0;
    }
    n += (st.camFbos?.bytes || 0) + (glCamCaches.get(st.gl)?.bytes || 0);
    return n;
  }
  // The view-sized textures drawn to off screen: the union of translucent segments and the pours' area sum.
  function freeTarget(st, key) {
    if (!st[key]) return;
    st.gl.deleteTexture(st[key].tex); st.gl.deleteFramebuffer(st[key].fb);
    st[key] = null;
  }
  function freeUnion(st) { freeTarget(st, "union"); freeTarget(st, "area"); }
  function freeViewport(st) {
    cancelSettle(st); freeWide(st);
    freeUnion(st);
    freeCamFbos(st.gl, st.camFbos); st.camFbos = null;
    for (const key of ["overlayCopy", "overlayWorld", "wideCanvas"]) releaseCanvas(st,key);
    releaseRevealCopy(st);
    dropExact(st); st.wideNowOff = false;
  }
  function freeBoard(st) {
    const gl = st.gl;
    freeScene(st, st.scene); st.scene = null;
    for (const S of st.parked?.values() || []) freeScene(st, S);
    st.parked?.clear();
    for (const [region, entry] of st.pours || []) dropPour(st, region, entry);
    if (st.pourAlternates) trimPourAlternates(st,0);
    for (const slab of [...(st.pourSlabs || [])]) freePourSlab(st, slab);
    st.openSlab?.clear();
    st.pourList = null;
    freeFan(gl,st.rects); st.rects = null;
    for (const b of Object.values(st.ui || {})) free(gl,b);
    st.uiKey = null;
    if (st.grid) { gl.deleteVertexArray(st.grid.vao); gl.deleteBuffer(st.grid.buffer); st.grid = null; }
    if (st.tint?.tex) gl.deleteTexture(st.tint.tex);
    st.tint = {key: "", byNet: null, tex: null, map: null};
    if (st.glyphs) { gl.deleteTexture(st.glyphs.tex); st.glyphs = null; }
    freeCamCache(gl);
  }
  const memoryLimit = (n, cap) => "this board needs " + Math.ceil(n / 1048576) + " MB of GPU memory (limit " + Math.round(cap / 1048576) + " MB)";
  const sameMemoryView = (over, doc, cap, w, h) => over?.doc === doc && over.cap === cap && over.w === w && over.h === h;
  function rejectMemory(I, st, doc, reason, kind = "cap") {
    hide(I);
    st.driverOutOfMemory = false; st.driverMemoryPending = false;
    const cap = capBytes(), {width:w, height:h} = I.canvas, c = I.cache;
    const prior = sameMemoryView(st.memoryRetry, doc, cap, w, h) ? st.memoryRetry : null;
    const delay = Math.min(8000, (prior?.delay || 250) * 2);
    st.over = {doc, cap, w, h, kind, reason, rev:c?.rev, to:c?.rev, items:c?.all?.length || 0,
      shrink:0, delay, retryAt:now() + delay, triedShrink:prior?.triedShrink};
    st.memoryRetry = null;
    freeViewport(st);
    freeBoard(st);
    G.WaffleCanvas.resizeBacking(st.canvas,1,1);
    st.backingValid = false;
    return false;
  }
  function retryMemory(st, c, cap, w, h, time, transient) {
    const over = st.over;
    if (!over) return true;
    const same = sameMemoryView(over, c.doc, cap, w, h);
    if (same) {
      if (transient || over.kind === "viewport") return false;
      const shrank = over.items - c.all.length >= Math.max(1, over.items / 8) ||
        c.rev === over.to && over.shrink >= 32;
      // One prompt retry for a clear drop in geometry. Snapshot lengths are
      // a cheap hint, so other changes can still retry after a failed estimate.
      if (time < over.retryAt) {
        if (!shrank || over.triedShrink) return false;
        over.triedShrink = true;
      } else if (over.kind === "cap" && over.rev === c.rev && !shrank) return false;
    }
    // A later render supplies demand for this retry. Never queue work while blocked.
    st.memoryRetry = same ? over : null;
    st.over = null; st.checkMemory = true;
    return true;
  }
  // Retained alternates and parked scenes give way before a live board falls back to 2D.
  function memory(I, st, doc, replacingViewport = false) {
    if (st.driverOutOfMemory) return rejectMemory(I, st, doc, "the GPU ran out of memory", "driver");
    if (!st.checkMemory) return true;
    const cap = capBytes(), backing = backingBytes(st);
    st.checkedCap = cap;
    let n = bytesOf(st) + backing;
    if (n > cap && replacingViewport) {
      // A full paint replaces rasters of the previous size.
      const {width:w, height:h} = I.canvas;
      const obsolete = r => r && (r.w !== w || r.h !== h);
      if (obsolete(st.union) || obsolete(st.area)) freeUnion(st);
      n = bytesOf(st) + backing;
    }
    if (n > cap && st.stats.pourCacheBytes) {
      trimPourAlternates(st, Math.max(0, st.stats.pourCacheBytes - (n - cap)));
      n = bytesOf(st) + backing;
      // (Alternates in a slab with fans that are shown free nothing until the slab is empty.)
      if (n > cap && st.stats.pourCacheBytes) { trimPourAlternates(st, 0); n = bytesOf(st) + backing; }
    }
    if (n > cap && st.wide) { freeWide(st); n = bytesOf(st) + backing; }
    if (n > cap && st.parked.size) {
      for (const S of st.parked.values()) freeScene(st, S);
      st.parked.clear(); st.lean = true; n = bytesOf(st) + backing;
    }
    st.checkMemory = false;
    if (n <= cap) { st.driverMemoryPending = true; st.driverMemoryEpoch++; return true; }
    return rejectMemory(I, st, doc, memoryLimit(n,cap));
  }
  function cancelDriverMemoryProbe(st) {
    const probe = st.driverMemoryProbe;
    if (!probe) return;
    st.driverMemoryProbe = null;
    probe.cancel?.();
    if (probe.fence) st.gl.deleteSync(probe.fence);
  }
  // A driver error query can wait for all queued WebGL commands. Keep one
  // in-flight fence, and seal newer work only after the renderer has gone quiet.
  function queueDriverMemoryProbe(I, st, doc) {
    if (!st.driverMemoryPending || !st.shown || st.lost || !visible()) return;
    const active = st.driverMemoryProbe;
    if (active?.doc === doc) { active.lastDraw = now(); return; }
    cancelDriverMemoryProbe(st);
    const gl = st.gl, idle = G.WaffleIdle;
    const probe = st.driverMemoryProbe = {doc, cancel:null, fence:null, lastDraw:now(), command:-1, memory:-1};
    const quietMs = 32; // Avoid the short idle slots between successive animation frames.
    function queue() {
      const id = idle ? idle.idle(poll, {timeout:100}) : setTimeout(poll,0);
      probe.cancel = idle ? () => idle.cancel(id) : () => clearTimeout(id);
    }
    function later(ms) {
      const id = setTimeout(queue, ms);
      probe.cancel = () => clearTimeout(id);
    }
    function nextFrame() {
      // Fence polling is observation, not a frame of editor work in WebKit's idle shim.
      const id = idle ? idle.sampleFrame(queue) : G.requestAnimationFrame(queue);
      probe.cancel = idle ? () => idle.cancelSample(id) : () => G.cancelAnimationFrame(id);
    }
    function unavailable() {
      if (gl.isContextLost()) { cancelDriverMemoryProbe(st); return; }
      rejectMemory(I, st, doc, "the GPU could not complete its memory check", "driver");
      repaint(I);
    }
    function poll(deadline) {
      probe.cancel = null;
      if (st.driverMemoryProbe !== probe) return;
      if (views.get(I) !== st || !st.shown || !visible() || st.lost ||
          I.cache?.doc !== doc || gl.isContextLost()) {
        cancelDriverMemoryProbe(st);
        return;
      }
      // A slice may still submit commands. If it is cancelled, close its memory accounting here.
      if (st.checkMemory && (st.settleJob || st.widePrep)) { later(quietMs); return; }
      if (st.checkMemory && !memory(I, st, doc)) { repaint(I); return; }
      if (probe.fence) {
        const status = gl.clientWaitSync(probe.fence,0,0);
        const current = probe.command === st.commandEpoch && probe.memory === st.driverMemoryEpoch;
        if (status === gl.TIMEOUT_EXPIRED) { if (current) nextFrame(); else later(quietMs); return; }
        if (status !== gl.ALREADY_SIGNALED && status !== gl.CONDITION_SATISFIED) { unavailable(); return; }
        if (current) { checkErrors(); return; }
        gl.deleteSync(probe.fence); probe.fence = null;
      }
      const wait = quietMs - (now() - probe.lastDraw);
      if (wait > 0 || deadline?.didTimeout) { later(deadline?.didTimeout ? quietMs : wait); return; }
      probe.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
      if (!probe.fence) { unavailable(); return; }
      probe.command = st.commandEpoch; probe.memory = st.driverMemoryEpoch;
      gl.flush(); st.stats.driverFenceSubmissions++;
      nextFrame();
    }
    function checkErrors() {
      const start = now();
      let oom = false;
      try {
        // WebGL keeps one flag per error kind. Drain the finite set so an
        // earlier benign error cannot conceal a later allocation failure.
        for (let i = 0; i < 8; i++) {
          const error = gl.getError();
          if (error === gl.OUT_OF_MEMORY) { oom = true; break; }
          if (error === gl.NO_ERROR || error === gl.CONTEXT_LOST_WEBGL) break;
        }
      } catch {}
      st.stats.driverMemoryChecks++;
      st.stats.driverMemoryCheckMs += now() - start;
      st.driverMemoryPending = false;
      cancelDriverMemoryProbe(st);
      if (oom) { rejectMemory(I, st, doc, "the GPU ran out of memory", "driver"); repaint(I); }
      else st.memoryRetry = null;
    }
    queue();
  }

  // ------------------------------------------------------------------ drawing
  // Tied layers use the reference painter's insertion order when available.
  // The retained buckets and layer controls determine the common geometry and band order.
  // S.layers only adds buckets during a scene's lifetime, so size tracks its membership.
  function layerPlan(st, opts, flipped) {
    const S = st.scene, active = opts.layer || "Top", mode = opts.layerMode, hidden = opts.hidden;
    const old = S.layerPlan;
    if (old && old.size === S.layers.size && old.active === active && old.mode === mode && old.flipped === flipped &&
        old.hidden.length === (hidden?.size || 0) && old.hidden.every(layer => hidden.has(layer))) return old;
    const ranks = new Map(), seen = new Map(), buckets = new Map(), rankOptions = {layer: active, layerMode: mode};
    const rank = layer => {
      if (!ranks.has(layer)) ranks.set(layer, layerRank(layer, rankOptions, flipped));
      return ranks.get(layer);
    };
    let tied = false;
    for (const [key, l] of S.layers) {
      const r = rank(l.layer);
      if (seen.has(r) && seen.get(r) !== l.layer) tied = true;
      seen.set(r, l.layer);
      if (PCB.visible(l.layer, l.rep, opts)) buckets.set(key, l);
    }
    return S.layerPlan = {size: S.layers.size, active, mode, flipped, hidden: [...(hidden || [])], rank, tied, buckets};
  }
  const passOrder = (plan, order, layer) => order?.get(layer) ?? plan.rank(layer);
  function orderedPasses(st, plan, order) {
    if (!plan.passes || plan.order !== order) {
      plan.order = order;
      plan.passes = [...plan.buckets].map(([key, l]) => ({key, layer: l.layer, l, order: passOrder(plan, order, l.layer)}))
        .sort((a, b) => a.order - b.order);
      plan.bandOrders = null;
      plan.pourPasses = null;
      st.stats.layerPassBuilds = (st.stats.layerPassBuilds || 0) + 1;
    }
    return plan.passes;
  }
  function drawPasses(st, plan, order, pours) {
    const base = orderedPasses(st, plan, order), extra = [];
    for (const layer of pours.keys()) if (!plan.buckets.has(layer)) extra.push(layer);
    if (!extra.length) return base;
    if (plan.pourPasses && extra.length === plan.extra.length && extra.every((layer, i) => layer === plan.extra[i]))
      return plan.pourPasses;
    // Geometry wins insertion-order ties with a pour-only layer. Distinct via
    // spans are separate buckets, even when they share the physical Multi rank.
    const added = extra.map(layer => ({key: layer, layer, l: null, order: passOrder(plan, order, layer)}));
    plan.extra = extra;
    plan.pourPasses = [...base, ...added].sort((a, b) => a.order - b.order);
    st.stats.layerPourPassBuilds = (st.stats.layerPourPassBuilds || 0) + 1;
    return plan.pourPasses;
  }
  function draw(I, st, doc, defs, opts, cam, c, list, wireResult, moving = wireResult === undefined, deferPourLod = moving) {
    st.baseReused = false; st.drawnBaseKey = null; st.pourLodDeferred = false;
    const [cx, cy, scale, flipped, width, height, dpr] = cam, gl = st.gl, S = st.scene, P = st.prog, sys = PCB.system;
    const kinds = PCB.opacity, layerAlpha = PCB.layerAlpha || (() => 1);
    // The view's device size: the backing can be larger while a pane resizes (place).
    const W = I.canvas.width, H = I.canvas.height, k = scale * dpr;
    const dx = (width / 2 + 8) / scale, dy = (height / 2 + 8) / scale;
    const x0 = cx - dx, x1 = cx + dx, y0 = cy - dy, y1 = cy + dy, B = c.bounds;
    const zoomed = B && (x0 > B[0] || y0 > B[1] || x1 < B[2] || y1 < B[3]);
    let skipped = 0, submitted = 0;
    const geometry = (b, start = 0, end = b.n) => {
      gl.bindVertexArray(b.vao);
      if (!zoomed || !b.geometry || b.n < PAGE * 3) { drawSlots(gl, b, start, end - start); submitted += end - start; return; }
      const pages = b.pages || (b.pages = []);
      let first = -1;
      for (let s = Math.floor(start / PAGE) * PAGE; s < end; s += PAGE) {
        const from = Math.max(start, s);
        const j = s / PAGE, q = pages[j] || (pages[j] = pageBounds(b, s, c.boxes));
        if (q[2] >= x0 && q[3] >= y0 && q[0] <= x1 && q[1] <= y1) { if (first < 0) first = from; }
        else {
          skipped += Math.min(s + PAGE, end) - from;
          if (first >= 0) { drawSlots(gl, b, first, from - first); submitted += from - first; first = -1; }
        }
      }
      if (first >= 0) { drawSlots(gl, b, first, end - first); submitted += end - first; }
    };
    let bytes = 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const ws = rgb(sys.workspace);
    gl.clearColor(ws[0], ws[1], ws[2], 1); gl.clearStencil(0); gl.stencilMask(0xff); gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    // CSS grid tracks can be fractional even at DPR 1. The 2D transform centres the drawing in their
    // actual CSS extent, whereas a WebGL viewport has an integer number of physical pixels.
    const cameraX = cx + (W - width * dpr) / (2 * k) * (flipped ? -1 : 1);
    const cameraY = cy + (H - height * dpr) / (2 * k);
    let cur = null, ox = 0;
    const v3 = (loc, c) => { const v = rgb(c); gl.uniform3f(loc, v[0], v[1], v[2]); };
    const use = p => {
      if (cur === p) return p.u;
      cur = p; gl.useProgram(p.p);
      const u = p.u;
      // A linked program keeps its uniforms when another program takes a layer pass.
      if (u.u_cam && (p.frame !== st.commandEpoch || p.offset !== ox)) {
        gl.uniform4f(u.u_cam, cameraX + ox, cameraY, k, flipped ? -1 : 1);
        p.offset = ox;
      }
      if (p.frame !== st.commandEpoch) {
        if (p.width !== W || p.height !== H) {
          if (u.u_res) gl.uniform2f(u.u_res, W, H);
          if (u.u_size) gl.uniform2f(u.u_size, W, H);
          p.width = W; p.height = H;
        }
        if (p.frame < 0) {
          if (u.u_tints) gl.uniform1i(u.u_tints, 1);
          if (u.u_tex) gl.uniform1i(u.u_tex, 0);
        }
        if (u.u_scale) gl.uniform1f(u.u_scale, scale);
        if (u.u_sel) v3(u.u_sel, sys.selection);
        if (u.u_kinds) gl.uniform4f(u.u_kinds, 1, kinds.track, kinds.via, kinds.pad);
        if (u.u_board) v3(u.u_board, sys.board);
        if (u.u_hole) {
          const holes = fault("holes");
          v3(u.u_hole, holes ? sys.padHole : sys.hole);
          v3(u.u_padHole, holes ? sys.hole : sys.padHole);
          v3(u.u_drillEdge, sys.drillEdge);
        }
        p.frame = st.commandEpoch;
      }
      return u;
    };
    let sp = (doc.grid || 0) * scale; const showGrid = opts.grid !== false && sp > 0 && Number.isFinite(sp); if (showGrid) while (sp < 12) sp *= 2;
    const grid = (fine, coarse, bg) => {
      const u = use(P.grid ||= program(gl, SRC.grid)), origin = I.worldToScreen([0, 0]);
      const fade = Math.min(1, (sp - 12) / 12), key = [...origin, width, height, dpr, sp].join(",");
      const Gd = st.grid ||= {vao:gl.createVertexArray(), buffer:gl.createBuffer(), key:null, count:0, bytes:0};
      gl.bindVertexArray(Gd.vao);
      if (Gd.key !== key) {
        const lines = [], each = G.WaffleCanvas.eachGridLine;
        for (const pass of fade < .5 ? [0,1,2,3] : [0,2,1,3]) {
          if (pass < 2 && fade <= 0) continue;
          each(origin[0], width, sp, dpr, pass, x => lines.push(x, 1, pass));
          each(origin[1], height, sp, dpr, pass, y => lines.push(y, 0, pass));
        }
        const data = new Float32Array(lines);
        gl.bindBuffer(gl.ARRAY_BUFFER, Gd.buffer);
        if (!Gd.bytes || data.byteLength > Gd.bytes) {
          // At the minimum grid pitch, a viewport owns at most this many lines.
          // Zoom changes their positions and count without resizing the GPU buffer.
          Gd.bytes = Math.max(data.byteLength, (Math.ceil(width / 12) + Math.ceil(height / 12) + 2) * 12);
          gl.bufferData(gl.ARRAY_BUFFER, Gd.bytes, gl.DYNAMIC_DRAW);
          st.stats.gridBufferAllocations++;
          gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0); gl.vertexAttribDivisor(0, 1);
          st.checkMemory = true;
        }
        if (data.length) gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
        Gd.key = key; Gd.count = data.length / 3; bytes += data.byteLength;
      }
      v3(u.u_fine, fine); v3(u.u_coarse, coarse); v3(u.u_fineOdd, G.WaffleCanvas.tint(fine, bg, fade)); v3(u.u_coarseOdd, G.WaffleCanvas.tint(coarse, bg, fade));
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, Gd.count);
    };
    // Stencil-then-cover even-odd fill of a fan set (bit 1); keep leaves the bit set (the board clip). clip:
    // 1 only inside the live-pour clip rectangles (stencil bit 2), -1 only outside them.
    let fanStencil = false, fanColor, fanAlpha;
    const beginFans = () => {
      if (fanStencil) return;
      fanStencil = true;
      gl.enable(gl.STENCIL_TEST); gl.stencilMask(1);
    };
    const finishFans = () => {
      if (!fanStencil) return;
      fanStencil = false;
      gl.disable(gl.STENCIL_TEST); gl.stencilMask(0xff);
    };
    const fanFill = (f, color, alpha, keep = false, clip = 0) => {
      if (!f.count) return;
      const u = use(P.fan);
      gl.bindVertexArray(f.vao);
      beginFans();
      gl.colorMask(false, false, false, false);
      gl.stencilFunc(clip ? gl.EQUAL : gl.ALWAYS, clip > 0 ? 2 : 0, clip ? 2 : 1); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
      gl.drawElements(gl.TRIANGLES, f.count, f.indexType, f.indexByteOffset || 0);
      gl.colorMask(true, true, true, true); gl.stencilFunc(gl.EQUAL, 1, 1); gl.stencilOp(gl.KEEP, gl.KEEP, keep ? gl.KEEP : gl.ZERO);
      if (color !== fanColor || alpha !== fanAlpha) {
        gl.uniform4f(u.u_rgba, color[0] * alpha, color[1] * alpha, color[2] * alpha, alpha);
        fanColor = color; fanAlpha = alpha;
      }
      // The parity pass already defines which samples can take color. A four-vertex cover
      // shades each accepted sample once and retains the existing stencil clear/keep rule.
      gl.drawArrays(gl.TRIANGLE_STRIP, f.cover, 4);
    };
    if (showGrid) grid(sys.workspaceGrid, sys.workspaceGridCoarse, sys.workspace);
    const substrate = doc.outline?.length >= 3 && !opts.hidden?.has("Board");
    if (substrate) {
      const f = outline(st, doc, c), b = rgb(sys.board);
      fanFill(f, b, 1, showGrid);
      if (showGrid) {
        beginFans(); gl.stencilFunc(gl.EQUAL, 1, 1); gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        grid(sys.boardGrid, sys.boardGridCoarse, sys.board);
      }
      finishFans();
      if (showGrid) gl.clear(gl.STENCIL_BUFFER_BIT);
    }
    const tint = tints(st, opts);
    const showWires = opts.showUnrouted && !opts.transientGeometry;
    if (showWires) airwires(S, wireResult === undefined ? I.airwireConnectivity(doc, defs) : wireResult, tint);
    // (The slots whose states the frames worked out, counted up: a selection or an edit costs its own objects' slots.)
    st.stats.stateSlots = (st.stats.stateSlots || 0) + states(S, opts, tint);
    const segs = (b, color, alpha, o = {}) => {
      const first = o.first ?? 0, end = o.end ?? b.n;
      if (end <= first) return;
      bytes += upload(st, b);
      const u = use(b.arcs?.size ? P.arcSeg ||= program(gl, segmentShader(true)) : P.seg);
      v3(u.u_color, color); gl.uniform1f(u.u_alpha, alpha);
      gl.uniform1f(u.u_onlyLit, o.onlyLit || 0); gl.uniform1f(u.u_minmul, o.minmul || 1); gl.uniform1f(u.u_tintmul, o.tintmul || 1);
      gl.uniform1f(u.u_tintOn, tint.byNet && o.tint ? 1 : 0);
      if (tint.byNet && o.tint) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tint.tex); gl.activeTexture(gl.TEXTURE0); }
      geometry(b, first, end);
    };
    const blobs = (b, color, alpha, l) => {
      if (!b.n) return;
      bytes += upload(st, b);
      const u = use(P.blob);
      v3(u.u_color, color); gl.uniform1f(u.u_alpha, alpha);
      const blind = l?.blind && (opts.layerMode !== "dim" || WaffleLayers.onLayer(l.layer, opts.layer || "Top", l.rep));
      gl.uniform1f(u.u_blind, blind && !fault("holes") ? 1 : 0);
      gl.uniform1f(u.u_viaOn, l ? 1 : 0); if (l) v3(u.u_via, PCB.viaInk(l.rep || {}, opts, false));
      if (blind) { v3(u.u_holeA, PCB.color(l.rep.fromLayer)); v3(u.u_holeB, PCB.color(l.rep.toLayer)); }
      geometry(b);
    };
    const captionInk = land => G.WaffleCanvas.lightInk(land) ? "#000000" : sys.padText;
    const glyphs = (b, layer, l, alpha) => {
      const A = b.n && S.captions && !fault("padText") ? glyphTexture(st) : null;
      if (!A) return;
      bytes += upload(st, b);
      const u = use(P.glyph ||= program(gl, SRC.glyph)), C = CAPTION, rep = l.rep || null;
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, A.tex);
      gl.uniform2f(u.u_cell, C.w, C.h); gl.uniform2f(u.u_atlas, A.w, A.h); gl.uniform1f(u.u_spread, C.spread);
      // padText: dark letters on a light land, else the pad text colour. A lit land takes the selection colour.
      v3(u.u_ink, captionInk(PCB.ink(layer, rep, opts, false))); v3(u.u_inkLit, captionInk(PCB.ink(layer, rep, opts, true)));
      v3(u.u_inkVia, captionInk(PCB.viaInk(l.rep || {}, opts, false)));
      // padText: a caption fades with its land.
      gl.uniform2f(u.u_alpha, alpha * kinds.pad, alpha * kinds.via);
      geometry(b);
    };
    const tris = (b, color, alpha, first = 0, end = b.n) => {
      if (end <= first) return;
      bytes += upload(st, b);
      const u = use(P.tri);
      v3(u.u_color, color); gl.uniform1f(u.u_alpha, alpha);
      geometry(b, first, end);
    };
    let usedUnion = false;
    // Segments under an opacity below 1: their union (MAX blending into a texture) composited once, so a
    // track's joints are not blended twice (a Canvas stroke covers each pixel once).
    const unionSegs = (b, color, alpha, o) => {
      if (!b.n) return;
      usedUnion = true;
      let U = st.union;
      if (!U || U.w !== W || U.h !== H) {
        freeTarget(st, "union");
        const tex = gl.createTexture(), fb = gl.createFramebuffer();
        gl.bindTexture(gl.TEXTURE_2D, tex); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, W, H);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        st.union = U = {tex, fb, w: W, h: H}; st.checkMemory = true;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, U.fb); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.blendEquation(gl.MAX); gl.blendFunc(gl.ONE, gl.ONE);
      segs(b, color, 1, o);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const u = use(P.copy ||= program(gl, SRC.copy));
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, U.tex); gl.uniform1f(u.u_alpha, alpha); gl.uniform1f(u.u_straight, 0);
      gl.uniform4f(u.u_maskInk,0,0,0,0);
      gl.uniform3f(u.u_xf, 1, 0, 0); gl.uniform1f(u.u_wrap, 0); gl.uniform2f(u.u_tsize, W, H);
      gl.bindVertexArray(st.empty); gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    // Keep-out and cutout guides of a layer: hatch, bands, then the dashed lines over both.
    const inView = b => {
      if (!zoomed) return true;
      const pages = b.pages || (b.pages = []);
      for (let s = 0; s < b.n; s += PAGE) {
        const q = pages[s / PAGE] || (pages[s / PAGE] = pageBounds(b, s, c.boxes));
        if (q[2] >= x0 && q[3] >= y0 && q[0] <= x1 && q[1] <= y1) return true;
      }
      return false;
    };
    const guides = (l, color, alpha) => {
      if (l.kfill.n) {
        bytes += upload(st, l.kfill);
        const u = use(P.hatch ||= program(gl, SRC.hatch));
        v3(u.u_color, color); gl.uniform1f(u.u_alpha, alpha);
        geometry(l.kfill);
      }
      // A band is one Canvas stroke at 35 %: its segments are unioned, and only when one is in view.
      if (l.kband.n && inView(l.kband)) unionSegs(l.kband, color, alpha * .35, {});
      if (l.kdash.n) {
        bytes += upload(st, l.kdash);
        const u = use(P.dash ||= program(gl, SRC.dash));
        v3(u.u_color, color); gl.uniform1f(u.u_alpha, alpha); gl.uniform1f(u.u_guides, opts.hideRegionGuides ? 0 : 1);
        geometry(l.kdash);
      }
    };
    if (substrate) segs(S.edge, sys.edge, 1);
    ui(I, st, opts, cam, doc, segs, blobs);
    // Poured copper, as canvas.js decides to show it.
    const corner = [(flipped ? width / 2 : -width / 2) / scale + cx, -height / 2 / scale + cy], far = [(flipped ? -width / 2 : width / 2) / scale + cx, height / 2 / scale + cy];
    const view = [Math.min(corner[0], far[0]), Math.min(corner[1], far[1]), Math.max(corner[0], far[0]), Math.max(corner[1], far[1])];
    const live = G.WafflePolygonPour, pours = new Map();
    sweepPours(st, list || doc.pcbDrawing?.pours, c.rev);
    // Live pour tile patches (polygon-pour.js paintPatch): a patch region draws inside its clip rectangles, the
    // stored regions of the patched pour outside them.
    const patches = new Map();
    if (list) for (const r of list) { const pt = r?.patch; if (pt && pt.rects && live?.tiles?.patches?.get(pt.id) === pt) patches.set(pt.id, pt); }
    if (list) for (const r of list) {
      const b = r?.bounds;
      if (!b || b.length !== 4 || !PCB.visible(r.layer, r, opts) || b[0] > view[2] || b[1] > view[3] || b[2] < view[0] || b[3] < view[1]) continue;
      let l = pours.get(r.layer);
      if (!l) {
        if (!PCB.visible(r.layer, null, opts)) continue;
        pours.set(r.layer, l = []);
      }
      l.push(r);
    }
    const rects = pt => {
      const v = new Float32Array(pt.rects.length * 8), ix = new Uint32Array(pt.rects.length * 6);
      const sx = x => (Math.round(((flipped ? cx - x : x - cx) * scale + width / 2) * dpr) / dpr - width / 2) / scale * (flipped ? -1 : 1) + cx;
      const sy = y => (Math.round(((y - cy) * scale + height / 2) * dpr) / dpr - height / 2) / scale + cy;
      pt.rects.forEach((q, j) => { const x0 = sx(q[0]), x1 = sx(q[2]), y0 = sy(q[1]), y1 = sy(q[3]); v.set([x0, y0, x1, y0, x1, y1, x0, y1], j * 8); ix.set([j * 4, j * 4 + 1, j * 4 + 2, j * 4, j * 4 + 2, j * 4 + 3], j * 6); });
      let R = st.rects;
      if (!R) { R = st.rects = {vao: gl.createVertexArray(), vb: gl.createBuffer(), ib: gl.createBuffer(), count: 0}; gl.bindVertexArray(R.vao); gl.bindBuffer(gl.ARRAY_BUFFER, R.vb); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, R.ib); gl.bindVertexArray(null); }
      gl.bindVertexArray(R.vao); gl.bindBuffer(gl.ARRAY_BUFFER, R.vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STREAM_DRAW);
      const size = v.byteLength + ix.byteLength;
      if (size > (R.bytes || 0)) st.checkMemory = true;
      R.bytes = size; R.count = ix.length;
      return R;
    };
    const clipRects = (pt, on) => {
      finishFans();
      const R = rects(pt);
      use(P.fan);
      gl.enable(gl.STENCIL_TEST); gl.colorMask(false, false, false, false); gl.stencilMask(2);
      gl.stencilFunc(gl.ALWAYS, on ? 2 : 0, 2); gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      gl.bindVertexArray(R.vao); gl.drawElements(gl.TRIANGLES, R.count, gl.UNSIGNED_INT, 0);
      gl.colorMask(true, true, true, true); gl.disable(gl.STENCIL_TEST); gl.stencilMask(0xff);
    };
    const pourFill = (r, color, alpha) => {
      const f = pourFan(st, r, k, deferPourLod);
      if (!f) return;
      const pt = fault("pourPatch") ? null : r.patch ? (patches.get(r.patch.id) === r.patch ? r.patch : null) : r.polygon != null ? patches.get(r.polygon) : null;
      if (!pt) { if (!r.patch) fanFill(f, color, alpha); return; }
      clipRects(pt, true);
      if (r.patch) fanFill(f, color, alpha * pt.alpha, false, 1);
      else {
        fanFill(f, color, alpha, false, -1);
        if (pt.alpha < 1) fanFill(f, color, alpha * (1 - pt.alpha), false, 1);
      }
      clipRects(pt, false);
    };
    // Pours in one ink with their exact area coverage (SRC.wind): added up in a texture of the view's size, then
    // composited once. Canvas covers a pixel by the area a path takes of it, and four samples cannot show a
    // gap or a hole narrower than a pixel.
    const areaFill = (fans, color, alpha) => {
      finishFans();
      let A = st.area;
      if (!A || A.w !== W || A.h !== H) {
        freeTarget(st, "area");
        st.area = A = areaTarget(gl, W, H); st.checkMemory = true;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, A.fb); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.blendFunc(gl.ONE, gl.ONE);
      let u = use(P.wind ||= program(gl, SRC.wind));
      gl.uniform2f(u.u_shift, (1 - 2 * AREA_REF[0]) / W, (1 - 2 * AREA_REF[1]) / H);
      for (const f of fans) if (f.count) { gl.bindVertexArray(f.vao); gl.drawElements(gl.TRIANGLES, f.count, f.indexType, f.indexByteOffset || 0); }
      u = use(P.edge ||= program(gl, SRC.edge));
      gl.uniform1f(u.u_near, st.areaNear);
      if (!fault("pourEdges")) for (const f of fans) {
        gl.bindVertexArray(f.evao);
        if (f.slab && f.slab.edgeBase !== f.vBase) {
          const base = f.vBase * 12;
          gl.bindBuffer(gl.ARRAY_BUFFER, f.vb);
          gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, base);
          gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 12, base + 12);
          gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 12, base + 8);
          f.slab.edgeBase = f.vBase;
        }
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, f.edges);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      u = use(P.area ||= program(gl, SRC.area));
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, A.tex);
      gl.uniform4f(u.u_rgba, color[0] * alpha, color[1] * alpha, color[2] * alpha, alpha);
      gl.bindVertexArray(st.empty); gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    // Layer passes in canvas.js's order (PCB.order, bottom layers above top ones on a flipped board).
    const active = opts.layer || "Top", lm = opts.layerMode;
    const plan = layerPlan(st, opts, flipped);
    let passes = drawPasses(st, plan, S.order, pours);
    if (fault("order")) {
      passes = passes.slice();
      const k2 = passes.findIndex(p => p.layer === "Bottom");
      if (k2 >= 0) passes.push(...passes.splice(k2, 1));
    }
    // Draw each selected track's edit handles after its segments. Later artwork on the
    // same layer covers the handles, just as in drawItem on the 2D canvas.
    const handleAt = new Map(), handleLimit = PCB.trackHandleLimit ?? 64;
    if ((opts.selected != null || opts.selectedIds?.size) && (opts.selectedIds?.size || 0) <= handleLimit) {
      const byId = S.byId || (S.byId = new Map(S.cache.all.map(i => [i.id, i])));
      const visitHandle = id => {
        const i = byId.get(id);
        if (!i || twoD(i) || !i.points || i.kind === "graphic" || !PCB.visible(boardLayer(i), i, opts)) return;
        const l = boardLayer(i); let a = handleAt.get(l); if (!a) handleAt.set(l, a = []); a.push(i);
      };
      if (opts.selectedIds?.size) for (const id of opts.selectedIds) visitHandle(id);
      if (opts.selected != null && !opts.selectedIds?.has(opts.selected)) visitHandle(opts.selected);
    }
    const handles = (list, base) => {
      if (!list) return;
      const U = st.ui, px = 1 / scale; clear(U.selOut); clear(U.selIn);
      for (const i of list) for (const p of i.points) {
        push(U.selOut, [p[0], p[1], 3.5 * px, 3.5 * px, 0, 1, 0, 1, 0, 0, 0, 0], EDGE, 0);
        push(U.selIn, [p[0], p[1], 2.5 * px, 2.5 * px, 0, 1, 0, 1, 0, 0, 0, 0], EDGE, 0);
      }
      blobs(U.selOut, sys.board, base); blobs(U.selIn, sys.selection, base);
    };
    passes.forEach(({key, layer, l, order}) => {
      const rs = pours.get(key);
      if (fault("offset")) { ox = layer === "Top" ? 1 / k : 0; cur = null; }
      const base = layerAlpha(layer), ink = PCB.ink(layer, l?.rep || null, opts, false);
      // Regions at rest take their area coverage, one pass for each ink. A region with a live patch, in a Repour
      // All reveal or on a context without the float texture is filled through the stencil.
      const exact = new Map();
      for (const r of rs || []) {
        const ink = PCB.ink(r.layer, r, opts, !!opts.highlight && opts.highlight === r.net), v = rgb(ink);
        // A Repour All reveal (pour-anim.js): the region's alpha, and its sweep as scissor columns.
        const A = G.WafflePourAnim?.gpu?.(r, cam, W);
        if (A === false) continue;
        if (!A && st.areaNear && !r.patch && !(r.polygon != null && patches.has(r.polygon))) {
          const f = pourFan(st, r, k, deferPourLod);
          if (f?.evao) { let a = exact.get(ink); if (!a) exact.set(ink, a = {v, fans: []}); a.fans.push(f); continue; }
        }
        if (A) { gl.enable(gl.SCISSOR_TEST); gl.scissor(A.x0, 0, A.x1 - A.x0, H); }
        pourFill(r, v, base * kinds.pour * (A ? A.alpha : 1));
        if (A) gl.disable(gl.SCISSOR_TEST);
      }
      finishFans();
      for (const a of exact.values()) areaFill(a.fans, a.v, base * kinds.pour);
      const chosen = handleAt.get(layer);
      if (!l) { handles(chosen, base); return; }
      // Net colours only where the 2D view shows them: not on dimmed layers.
      const tintOn = !(lm === "dim" && !WaffleLayers.onLayer(layer, active, l.rep));
      // The layer's fills and lines. What draws between runs of its segments, by the segment slot it precedes:
      // a selected track's handles after that track and, where net-coloured tracks share a copper layer with
      // filled graphics, each fill in document order (Canvas paints one object at a time, so a fill covers the
      // tracks before it and lies under the ones after).
      const translucent = base * Math.min(1, kinds.track) < 1, between = [];
      const fills = tint.byNet && tintOn && l.tri.n && l.seg.n && WaffleLayers.index(layer) >= 0 ? fillOrder(S, l) : null;
      // A union pass covers the whole view: a translucent layer orders at most a few fills.
      if (fills && !(translucent && fills.length > 8)) for (const f of fills) between.push({at: f.at, draw: () => tris(l.tri, ink, base, f.first, f.end)});
      else tris(l.tri, ink, base);
      if (chosen && !translucent) for (const item of chosen) {
        let end = l.seg.n;
        for (const [buffer, first, count] of S.recs.get(item.id) || []) if (buffer === l.seg) end = first + count;
        between.push({at: end, draw: () => handles([item], base)});
      }
      between.sort((a, b) => a.at - b.at);
      const lines = (first, end) => {
        if (end <= first) return;
        if (translucent) unionSegs(l.seg, ink, base, {tint: tintOn, first, end});
        else segs(l.seg, ink, base, {tint: tintOn, first, end});
      };
      let drawn = 0;
      for (const step of between) { lines(drawn, step.at); step.draw(); drawn = Math.max(drawn, step.at); }
      lines(drawn, l.seg.n);
      if (translucent) handles(chosen, base);
      blobs(l.blob, ink, base, l);
      if (opts.viaMarks !== false) blobs(l.viaMarks, ink, base);
      tris(l.ptri, ink, base);
      if (base < 1) unionSegs(l.pseg, ink, base, {}); else segs(l.pseg, ink, base);
      blobs(l.pblob, ink, base, l);
      guides(l, ink, base);
      glyphs(l.cap, layer, l, base);
      // Lettering below its smallest readable size submits nothing (its boxes aside).
      const readable = scale > l.xseg.textFrom;
      if (readable || l.xtri.textBoxes) tris(l.xtri, ink, base);
      if (readable) { if (base < 1) unionSegs(l.xseg, ink, base, {}); else segs(l.xseg, ink, base); }
    });
    if (showWires && moving) {
      const hl = !!opts.highlight;
      const wireOpts = {onlyLit: hl ? 1 : 0, minmul: hl ? 1.5 : 1, tintmul: hl ? 4 / 3 : 1.5, tint: true};
      if (S.airGroups) for (const range of airwireRanges(I, S, tint.byNet)) segs(S.air, sys.connection, 1, {...wireOpts, ...range});
      else segs(S.air, sys.connection, 1, wireOpts);
    } else if (showWires && S.air.n) {
      // Prepare the retained geometry before input starts. Only the overlay paints
      // the lines now, and the first moving frame can reuse these instances.
      bytes += upload(st, S.air);
    }
    const camOverlay = !opts.noCamOverlay && camOverlayProvider?.(doc);
    if (camOverlay?.layers?.length) {
      renderCamOverlay(st, camOverlay, cameraX + ox, cameraY, k, flipped ? -1 : 1, W, H);
    }
    if (st.union) {
      if (usedUnion) st.unionIdle = 0;
      else if (!moving && ++st.unionIdle >= 4) { freeTarget(st, "union"); st.unionIdle = 0; }
    }
    gl.bindVertexArray(null);
    st.stats.frameUpload = bytes;
    st.stats.submitted = submitted; st.stats.culled = skipped;
  }
  // Screen-space marks drawn on the GPU between the board edge and the copper, as canvas.js paints them: the
  // origin marker (a 5 px circle and a cross) and the board-shape edit handles (squares on vertices, circles on
  // edge midpoints).
  function ui(I, st, opts, cam, doc, segs, blobs) {
    const U = st.ui, sys = PCB.system;
    const handles = opts.boardHandles, activeH = opts.boardHandleActive;
    // The marks are in world space for this camera: with the same camera and origin (a window
    // uncovered, a redraw with nothing changed) the uploaded instances draw again as they are.
    const key = handles?.length ? null : [...cam, opts.origin !== false, ...(doc.origin || [0, 0])].join(",");
    if (key === null || key !== st.uiKey) {
      st.uiKey = key;
      marks(I, U, opts, cam, doc, handles, activeH);
    }
    blobs(U.ring, sys.origin, 1); segs(U.line, sys.origin, 1);
    blobs(U.hFill, sys.workspace, 1); blobs(U.hOn, sys.selection, 1); blobs(U.hLine, sys.selection, 1);
  }
  function marks(I, U, opts, cam, doc, handles, activeH) {
    const [cx, cy, scale, flipped, width, height] = cam;
    const toWorld = (x, y) => [(flipped ? width / 2 - x : x - width / 2) / scale + cx, (y - height / 2) / scale + cy];
    const px = 1 / scale;
    for (const b of [U.ring, U.line, U.hFill, U.hOn, U.hLine]) clear(b);
    if (opts.origin !== false) {
      const [x, y] = I.worldToScreen(doc.origin || [0, 0]);
      if (!(x < -12 || y < -12 || x > width + 12 || y > height + 12)) {
        const X = Math.round(x), Y = Math.round(y), c = toWorld(X + .5, Y + .5);
        push(U.ring, [c[0], c[1], 5.5 * px, 5.5 * px, 0, 4, 5 * px, 0, 0, 0, 0, 0], EDGE, 0);
        const a = toWorld(X - 9, Y + .5), b = toWorld(X + 10, Y + .5), d = toWorld(X + .5, Y - 9), e = toWorld(X + .5, Y + 10);
        push(U.line, [a[0], a[1], b[0], b[1], 0, 1, 0, 0], EDGE, 0); push(U.line, [d[0], d[1], e[0], e[1], 0, 1, 0, 0], EDGE, 0);
      }
    }
    if (handles?.length) for (const h of handles) {
      const [x, y] = I.worldToScreen(h.at);
      if (x < -8 || y < -8 || x > width + 8 || y > height + 8) continue;
      const on = !!activeH && h.type === activeH.type && h.ref.contour === activeH.ref.contour && h.ref.index === activeH.ref.index;
      const X = Math.round(x), Y = Math.round(y);
      if (h.type === "vertex") {
        const c = toWorld(X, Y);
        push(on ? U.hOn : U.hFill, [c[0], c[1], 3.5 * px, 3.5 * px, 0, 1, 0, 0, 0, 0, 0, 0], EDGE, 0);
        push(U.hLine, [c[0], c[1], 4 * px, 4 * px, 0, 6, .5 * px, 0, 0, 0, 0, 0], EDGE, 0);
      } else {
        const c = toWorld(X + .5, Y + .5);
        push(on ? U.hOn : U.hFill, [c[0], c[1], 3 * px, 3 * px, 0, 0, 0, 0, 0, 0, 0, 0], EDGE, 0);
        push(U.hLine, [c[0], c[1], 3.5 * px, 3.5 * px, 0, 4, 3 * px, 0, 0, 0, 0, 0], EDGE, 0);
      }
    }
  }

  // Layers that tie in PCB.order paint in the order the objects in view are met (scope). An edit
  // of objects leaves that order in two cases. Every layer the objects paint, before and after, is
  // a layer of the scene with a rank of its own: such an object is not one a tied layer is first
  // met at, and it brings or takes no layer. Or an object changed where it stands in the list (a
  // part moved or turned), paints the same layers as before, and is in view as before: it is met
  // at the same place with the same layers. The change summary (edit-summary.js) names the
  // objects; anything else that changed, an object that came or went on a tied layer, or an edit
  // the journal cannot name, asks the order again.
  function orderStands(I, S, doc, defs, c) {
    const E = G.WaffleEditSummary, at = S.orderAt;
    if (!E || !at || at.doc !== doc || at.defs !== defs || at.size !== S.layers.size || at.lod !== c.lod || !I.paintLayers || G.WaffleJournal?.unrecorded?.()) return false;
    const B = c.bounds, v = at.viewport, whole = !!(B && v[0] <= B[0] && v[1] <= B[1] && v[2] >= B[2] && v[3] >= B[3]);
    if (whole !== at.whole) return false;
    const sum = E.of(doc, at.cursor, {defs});
    if (!sum?.outside || sum.outside.any || sum.outside.pours) return false;
    const alone = side => !side || I.paintLayers(doc, defs, side.item).every(layer => at.alone.has(layer));
    // Met by the painter: every object with a box when the view holds the whole board, else those whose box reaches the view.
    const met = box => !!box && box.every(Number.isFinite) && (whole || box[0] <= v[2] && box[2] >= v[0] && box[1] <= v[3] && box[3] >= v[1]);
    // Whether no object the journal names was taken out of the list and put back (it may stand elsewhere in it): asked once.
    let stayed;
    const inPlace = () => stayed ??= !!G.WaffleJournal?.orderedItemChanges?.(doc, sum.from, id => !!sum.objects.get(id)?.was);
    for (const o of sum.objects.values()) {
      if (alone(o.was) && alone(o.now)) continue;
      if (!o.was || !o.now || !o.live || !I.itemBox || !inPlace()) return false;
      const before = I.paintLayers(doc, defs, o.was.item), after = I.paintLayers(doc, defs, o.live);
      if (before.length !== after.length || before.some((layer, i) => layer !== after[i])) return false;
      if (met(I.itemBox(doc, defs, o.was.item)) !== met(I.itemBox(doc, defs, o.live))) return false;
    }
    at.cursor = sum.cursor;
    return true;
  }
  // The ids a view's options mark as chosen (canvas.js chosen()).
  function chosenIds(opts) {
    const ids = new Set(opts.selectedIds || []);
    if (opts.selected != null) ids.add(opts.selected);
    return ids;
  }
  // Whether the layer order stands for another selection of the same view. An object that came into or
  // left the selection may be met where it stands instead of with its batch, which moves a layer in the
  // order only where that layer ties with another and is not met before the object: so every layer such
  // an object paints either has a rank of its own (orderAt.alone), or was first met (orderMet) by an object
  // before it in the list the order read (orderList). That list is read up to the latest of those first
  // meetings, which come early in a board's list; past FIRST_MET objects the order is asked again.
  const FIRST_MET = 4096;
  function selectionStands(I, S, doc, defs, c, opts) {
    const at = S.orderAt, was = S.orderChosen, met = S.orderMet, list = S.orderList;
    if (!at || at.doc !== doc || at.defs !== defs || !was || !I.paintLayers || !c.byId) return false;
    if ((opts.selectedIds?.size || 0) + was.size > 128) return false;
    const now = chosenIds(opts);
    if (now.size + was.size > 128) return false;
    const stands = id => {
      const item = c.byId.get(id);
      if (!item) return true;
      let before = -1;
      for (const layer of I.paintLayers(doc, defs, item)) {
        if (at.alone.has(layer)) continue;
        const k = met?.get(layer);
        if (k === undefined || !list || k >= Math.min(list.length, FIRST_MET)) return false;
        if (k > before) before = k;
      }
      for (let k = 0; k <= before; k++) if (list[k] === item) return false;
      return true;
    };
    for (const id of now) if (!was.has(id) && !stands(id)) return false;
    for (const id of was) if (!now.has(id) && !stands(id)) return false;
    return true;
  }
  // A frame's view for the 2D top layer: the viewport, whether the active layer is painted
  // above everything, and the options for a flipped board. It also settles the order of layers that tie in
  // PCB.order, which canvas.js paints in the order it meets them in view.
  function scope(I, st, doc, defs, opts, cam, list, retainQuery = true) {
    const [cx, cy, scale, flipped, width, height] = cam;
    const e = 7 / scale, x0 = (flipped ? width / 2 : -width / 2) / scale + cx, x1 = (flipped ? -width / 2 : width / 2) / scale + cx;
    const viewport = [Math.min(x0, x1) - e, -height / 2 / scale + cy - e, Math.max(x0, x1) + e, height / 2 / scale + cy + e];
    const S = st.scene, c = S.cache, B = c.bounds;
    // A layer painted above everything: the active layer in dim and single-layer modes, or an active non-copper layer.
    const active = opts.layer || "Top", top = PCB.order(active, active, opts.layerMode) >= 200;
    const o2 = flipped ? {...opts, flipped: true} : opts;
    const plan = layerPlan(st, opts, flipped);
    // Single-layer mode shows only the active layer and spanning Multi copper, whose ranks differ.
    const tied = opts.layerMode !== "single" && I.paintOrder && plan.tied;
    const baseKey = tied ? [...cam, active, opts.layerMode, ...(opts.hidden || []), opts.highlight || "", ...(goneIds(opts) || [])].join("|") : null;
    const viewKey = tied ? baseKey + "|" + selectionToken(opts) : null, key = tied ? c.rev + "|" + viewKey : null;
    // The same view after an edit that cannot change the order (orderStands): the order is not asked again.
    if (tied && key !== S.orderKey && S.order && S.orderView === viewKey && S.orderPours === list && !opts.transientGeometry &&
        orderStands(I, S, doc, defs, c)) { S.orderKey = key; S.orderRev = c.rev; }
    // The same view and board with another selection: a selected object is painted on its own (not in its
    // batch), so it may meet a layer first. Where every layer the objects that came into or left the
    // selection paint has a rank of its own, no tie can change (selectionStands) and the order stands.
    if (tied && key !== S.orderKey && S.order && S.orderBase === baseKey && S.orderRev === c.rev && S.orderPours === list && !opts.transientGeometry &&
        selectionStands(I, S, doc, defs, c, opts)) { S.orderKey = key; S.orderView = viewKey; S.orderChosen = chosenIds(opts); }
    const orderChanged = tied && (key !== S.orderKey || S.orderPours !== list);
    if (orderChanged) {
      let pourLayers = null;
      for (const r of list || []) {
        const b = r?.bounds;
        if (!Array.isArray(b) || b.length !== 4 || !PCB.visible(r.layer, r, opts) ||
            b[0] > viewport[2] || b[1] > viewport[3] || b[2] < viewport[0] || b[3] < viewport[1]) continue;
        (pourLayers ||= new Set()).add(r.layer);
      }
      // The reference painter visits visible pours before its board items.
      // Their layer sequence can change a tie even for an existing bucket.
      const contribution = pourLayers ? JSON.stringify([...pourLayers].sort((a, b) => plan.rank(a) - plan.rank(b))) : "";
      if (key !== S.orderKey || contribution !== S.orderPourSignature) {
        // The objects in view (the scene's list when the whole board is). Stationary tool frames share one query.
        let all = null;
        if (!(B && viewport[0] <= B[0] && viewport[1] <= B[1] && viewport[2] >= B[2] && viewport[3] >= B[3])) {
          const rev = c.rev, keep = retainQuery && rev != null && G.WaffleSpatial, prior = keep && S.viewItems;
          if (prior && prior.rev === rev && viewport.every((edge, i) => edge === prior.viewport[i])) all = prior.all;
          else {
            all = I.query(doc, defs, viewport);
            if (keep) S.viewItems = {rev, viewport, all};
          }
          if (goneIds(opts)?.length) { const gone = new Set(goneIds(opts)); all = all.filter(i => !gone.has(i.id)); }
        }
        const exact = I.paintOrder(doc, defs, o2, all || c.all, viewport, list);
        const names = [...new Set([...exact, ...[...S.layers.values()].map(l => l.layer)])].sort((a, b) => plan.rank(a) - plan.rank(b));
        if (S.order?.size !== names.length || names.some((layer, i) => S.order.get(layer) !== i))
          S.order = new Map(names.map((l, i) => [l, i]));
        S.orderKey = key; S.orderPourSignature = contribution; S.orderView = viewKey;
        S.orderBase = baseKey; S.orderRev = c.rev; S.orderChosen = (opts.selectedIds?.size || 0) <= 128 ? chosenIds(opts) : null; const first = I.firstMet?.(); S.orderMet = first?.met || null; S.orderList = first?.candidates || null;
        // The scene's layers whose rank no other layer of the order shares (orderStands).
        const E = G.WaffleEditSummary, cursor = !opts.transientGeometry && E ? E.cursor(doc, {defs}) : null;
        if (!cursor?.stamp) S.orderAt = null;
        else {
          const alone = new Set(), scene = new Set();
          for (const l of S.layers.values()) scene.add(l.layer);
          names.forEach((layer, i) => {
            const r = plan.rank(layer);
            if (scene.has(layer) && (!i || plan.rank(names[i - 1]) !== r) && (i + 1 === names.length || plan.rank(names[i + 1]) !== r)) alone.add(layer);
          });
          S.orderAt = {doc, defs, cursor, size: S.layers.size, alone, viewport, lod: c.lod,
            whole: !!(B && viewport[0] <= B[0] && viewport[1] <= B[1] && viewport[2] >= B[2] && viewport[3] >= B[3])};
        }
      }
      S.orderPours = list;
    } else if (!tied) {
      S.order = null; S.orderKey = null; S.orderPours = null; S.orderAt = null;
    }
    return {viewport, top, active, o2};
  }
  // Mutate one settled connection for the pixel gate, keeping the reference path and
  // the editor's connectivity cache intact.
  function faultWireRaster(I, wires, opts, deviceScale, paint) {
    const saved = I.connectivity;
    const replace = airwires => { I.connectivity = {...saved, index:null, result:{...saved.result, airwires}}; };
    try {
      if (fault("wireGeometry")) {
        const [first, ...rest] = wires;
        const move = ([x,y]) => [x, y + 1/deviceScale];
        replace([{...first, from:move(first.from), to:move(first.to)}, ...rest]);
        paint(opts.netColors);
      } else {
        const tinted = wires.filter(w => opts.netColors?.get(w.net));
        const late = tinted.length && wires.find(w => !opts.netColors.get(w.net) && tinted.some(t =>
          G.WaffleGeometry.segmentDistance(w.from, w.to, t.from, t.to) === 0));
        if (late) replace(wires.filter(w => w !== late));
        paint(opts.netColors);
        if (late) { replace([late]); paint(null); }
      }
    } finally { I.connectivity = saved; }
  }
  // Foreground cameras take turns one step per task. Speculative wide artwork waits for
  // display refresh and shares one measured budget. An indivisible step can overrun.
  // Aim for about half the observed refresh interval, up to 8 ms. Very fast displays and
  // sufficiently expensive individual steps can still see work span refreshes.
  const SLICE_MS = 3.5;
  const cameraSlices = new Set(), wideSlices = new Set();
  let cancelSliceFrame = null, runningSliceFrame = false, lastSliceFrame = null, cameraTask = false;
  const postExactSlices = typeof G.MessageChannel === "function";
  let exactChannel = null, exactDispatch = null;
  function closeExactChannel() {
    exactDispatch = null;
    const channel = exactChannel;
    exactChannel = null;
    channel?.port1.close();
    channel?.port2.close();
  }
  function scheduleSliceFrame() {
    if (runningSliceFrame) return;
    const exact = postExactSlices && cameraSlices.size > 0;
    if (cancelSliceFrame) {
      if (cameraTask === exact && (cameraSlices.size || wideSlices.size)) return;
      cancelSliceFrame(); cancelSliceFrame = null;
    }
    cameraTask = exact;
    if (exact) {
      // A ready foreground camera is already stationary. Yield to input and
      // other panes after each checked step instead of waiting for display refresh.
      lastSliceFrame = null;
      if (!exactChannel) {
        const channel = exactChannel = new G.MessageChannel();
        channel.port1.onmessage = () => {
          if (exactChannel !== channel) return;
          const posted = exactDispatch;
          exactDispatch = null;
          const accepted = posted && posted.recorder.rendererStageEpoch === posted.epoch &&
            posted.job === cameraSlices.values().next().value;
          if (accepted) posted.elapsed = now() - posted.at;
          runSliceFrame(0,true,accepted ? posted : null);
        };
      }
      const recorder = G.WaffleDiagnostics?.performance, epoch = recorder?.rendererStageEpoch;
      if (epoch) exactDispatch = {recorder, epoch, job: cameraSlices.values().next().value, at: now()};
      exactChannel.port2.postMessage(null);
      cancelSliceFrame = closeExactChannel;
      return;
    }
    closeExactChannel();
    if (!(cameraSlices.size || wideSlices.size)) { lastSliceFrame = null; return; }
    const afterRefresh = at => {
      const budget = lastSliceFrame === null ? 5 : Math.max(5, Math.min(8, (at - lastSliceFrame) / 2));
      lastSliceFrame = at;
      const timer = setTimeout(() => runSliceFrame(budget), 0);
      cancelSliceFrame = () => clearTimeout(timer);
    };
    const idle = G.WaffleIdle;
    const id = idle ? idle.sampleFrame(afterRefresh) : G.requestAnimationFrame(afterRefresh);
    cancelSliceFrame = () => idle ? idle.cancelSample(id) : G.cancelAnimationFrame(id);
  }
  function runSliceFrame(budget, exact = false, dispatch = null) {
    cancelSliceFrame = null;
    runningSliceFrame = true;
    let remaining = budget;
    try {
      while (cameraSlices.size || wideSlices.size) {
        if (postExactSlices && exact !== (cameraSlices.size > 0)) break;
        const jobs = cameraSlices.size ? cameraSlices : wideSlices, job = jobs.values().next().value;
        if (remaining < budget && job.estimate > remaining) break;
        jobs.delete(job);
        const start = now();
        job.step(dispatch);
        if (exact) break;
        remaining -= Math.max(.25, now() - start);
      }
    } finally {
      runningSliceFrame = false;
      scheduleSliceFrame();
    }
  }
  function queueSlice(job, own) {
    const jobs = own ? cameraSlices : wideSlices;
    jobs.add(job);
    job.cancel = () => { jobs.delete(job); scheduleSliceFrame(); };
    scheduleSliceFrame();
  }
  // What a new camera needs besides the retained geometry, in idle steps, so the frame that ends a zoom does
  // not block input: that frame draws from what it has, and the exact frame follows once this is done. The
  // one step is the view's scope. A camera, revision or visibility change abandons it.
  // target: the view's canvas, or the wide copy's; cam: the camera to prepare for (I.withCamera).
  function settleSlices(I, st, doc, defs, opts, list, name, cam, target, done) {
    const own = target === I.canvas, W = I.canvas.width, H = I.canvas.height;
    cancelSlices(st, name);
    const rev = st.scene?.rev, at = I.cam().join();
    const job = st[name] = {at, V: null, step, estimate: 1, cancel: null};
    const queue = () => queueSlice(job, own);
    function step(dispatch) {
      job.cancel = null;
      if (st[name] !== job) return;
      const current = views.get(I) === st && !st.lost && st.shown && visible() && st.scene?.rev === rev &&
        I.cache?.doc === doc && I.canvas.width === W && I.canvas.height === H && (own || canPrepaintWide(I));
      if (!current || I.cam().join() !== at) {
        // Abandon the job. If only the camera changed, a queued gesture frame may already own the repaint.
        cancelSlices(st, name); st.stats.sliceAbandoned = (st.stats.sliceAbandoned || 0) + 1;
        if (own && views.get(I) === st && st.shown) repaint(I,current);
        return;
      }
      const t0 = now(), keep = I.ctx;
      try {
        I.ctx = target.getContext("2d");
        // The visible exact draw can reuse this viewport. Wide prep has its own camera.
        I.withCamera(cam[0], cam[1], cam[2], () => { job.V = scope(I, st, doc, defs, opts, I.cam(), list, own); });
      } catch (e) {
        // A reentrant paint can replace this job before validation fails.
        if (st[name] === job) {
          cancelSlices(st, name);
          if (own) repaint(I);
        }
        return;
      }
      finally { I.ctx = keep; }
      if (st[name] !== job) return;
      if (st.driverOutOfMemory) { cancelSlices(st, name); memory(I, st, doc); repaint(I); return; }
      const ms = now() - t0;
      if (dispatch && dispatch.recorder.rendererStageEpoch === dispatch.epoch)
        dispatch.recorder.renderStage("stationary-dispatch", dispatch.elapsed);
      st.stats.slices = (st.stats.slices || 0) + 1; st.stats.sliceMs = Math.max(st.stats.sliceMs || 0, ms);
      st.stats[own ? "settleWorkMs" : "wideWorkMs"] += ms;
      job.estimate = SLICE_MS;
      st[name] = null;
      done(job.V);
      if (!memory(I, st, doc)) repaint(I);
      else queueDriverMemoryProbe(I, st, doc);
    }
    queue();
  }
  // Selection boxes, Board Planning, settled connection lines and tools above the GPU board.
  function overlay(I, st, doc, defs, opts, cam, V, exactWires, frame) {
    const key = overlayKey(opts);
    // A Repour All reveal frame (pour-anim.js) changes only how pours paint. The selection, Board Planning and
    // settled wires below the tools are then the pixels the frame before it painted: copy them back
    // instead of stroking every wire again.
    const reveal = exactWires && G.WafflePourAnim?.active?.(doc) && !fault("wireGeometry") && !fault("wireTintOrder") ?
      {doc, wires: exactWires, at: [st.scene.cache.rev, ...cam, I.canvas.width, I.canvas.height, key, opts.highlight ?? "",
        st.tint.key, PCB.system.selection, PCB.system.connection, opts.planning?.selected ?? ""].join("|")} : null;
    const kept = st.revealCopy;
    if (reveal && kept && kept.doc === doc && kept.wires === exactWires && kept.at === reveal.at && st.overlayKey === key) {
      const g = I.ctx;
      g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = "copy";
      g.drawImage(kept.canvas, 0, 0); g.restore();
      I.boardTransform();
      st.stats.revealCopies++;
      overlayTop(I, doc, defs, opts, null, undefined, V, frame);
      return;
    }
    st.overlayKey = key;
    overlayWorld(I, st, doc, defs, opts, cam, V);
    if (exactWires) {
      // The editor already has a transparent tool canvas. Rasterize the settled wire path there
      // with the same stroke as Canvas 2D, without uploading another texture to the GPU.
      const viewport = I.artworkViewport();
      const paint = colors => I.drawAirwires(doc, defs, viewport, opts.highlight, false, colors);
      if (fault("wireGeometry") || fault("wireTintOrder")) faultWireRaster(I, exactWires, opts, cam[2]*cam[6], paint);
      else paint(opts.netColors);
    }
    if (reveal) st.revealCopy = {...reveal, canvas: copyCanvas(I.canvas, kept?.canvas)};
    else releaseRevealCopy(st);
    overlayTop(I, doc, defs, opts, null, undefined, V, frame);
  }
  function releaseRevealCopy(st) {
    if (st.revealCopy) { st.revealCopy.canvas.width = st.revealCopy.canvas.height = 1; st.revealCopy = null; }
  }
  function overlayTop(I, doc, defs, opts, area, strips, V, frame) {
    const before = overlays, g = I.ctx;
    overlays = true;
    g.save?.();
    try { I.paintTop(doc, defs, opts, area, true, doc.outline?.length >= 3 && !opts.hidden?.has("Board"), strips, V, frame); }
    finally { g.restore?.(); overlays = before; }
  }
  // What the world overlay shows besides the board revision: the selection, Board Planning and the layer view.
  // A wide copy painted for another key is stale.
  function overlayKey(opts) {
    const planning = G.WaffleStackup?.isPlanning?.() && G.WaffleRigidFlex ? opts.planning || {} : null;
    return [selectionToken(opts), planning ? "planning " + displayUnits() : "", planning?.selected ?? "",
      opts.layer || "", opts.layerMode || "",
      opts.hidden?.size ? [...opts.hidden].join("\u0001") : "",
      opts.visibleLayers ? "v:" + opts.visibleLayers.join("\u0001") : ""].join("|");
  }
  function baseFrameKey(st, doc, opts, cam, c, frame, list) {
    if (opts.boardHandles?.length || G.WafflePourAnim?.active?.(doc) || list?.some(r => r?.patch)) return null;
    if (!opts.noCamOverlay && camOverlayProvider?.(doc)?.layers?.length) return null;
    const hidden = goneIds(opts), sys = PCB.system, nc = opts.netColors, pourPaint = list?.length ? G.WafflePourPaint : null;
    const netColors = nc?.size ? (st.tint?.map === nc && st.tint.size === nc.size ? st.tint.key : [...nc].map(([n, k]) => n + "=" + k).join(";")) : "";
    return [c.rev, c.docSig || "", ...cam, doc.grid || 0, doc.origin?.[0] || 0, doc.origin?.[1] || 0, doc.outline?.length || 0,
      opts.grid !== false ? 1 : 0, opts.origin !== false ? 1 : 0, opts.viaMarks !== false ? 1 : 0,
      opts.netNames !== false ? 1 : 0, opts.hideRegionGuides ? 1 : 0, opts.transientGeometry ? 1 : 0,
      opts.showUnrouted ? 1 : 0, opts.highlight || "", netColors,
      hidden?.length ? hidden.join(",") : "", overlayKey(opts),
      appearanceVersion, sys.workspace, sys.board, sys.selection, sys.edge, sys.connection,
      pourPaint ? pourPaint.lod.version : "", frame?.state ?? "", G.__waffleGpuFault || ""].join("|");
  }
  function restoreWorldOverlay(I, st) {
    const g = I.ctx;
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = "source-over";
    if (st.overlayWorld) {
      g.save(); g.globalCompositeOperation = "copy";
      g.drawImage(st.overlayWorld, 0, 0);
      g.restore();
    } else g.clearRect(0, 0, I.canvas.width, I.canvas.height);
  }
  function reuseBaseFrame(I, st, doc, defs, opts, cam, c, list, wireResult, frame, t0, stages) {
    const E = st.exact, exactWires = E.wires;
    restoreWorldOverlay(I, st);
    I.boardTransform();
    if (exactWires) {
      // Stroke the cached Path2D directly onto I.canvas rather than round-tripping through an
      // offscreen copy (transparent GPU-accelerated 2D copies quantize premultiplied RGB by +-1).
      const viewport = I.artworkViewport();
      const paint = colors => I.drawAirwires(doc, defs, viewport, opts.highlight, false, colors);
      if (fault("wireGeometry") || fault("wireTintOrder")) faultWireRaster(I, exactWires, opts, cam[2] * cam[6], paint);
      else paint(opts.netColors);
    }
    overlayTop(I, doc, defs, opts, null, undefined, st.exactV || null, frame);
    st.baseReused = true;
    st.redrawBase = () => draw(I, st, doc, defs, opts, cam, c, list, wireResult, false);
    const elapsed = now() - t0, a = st.stats.acc;
    a.n++; a.gesture++; a.overlay += elapsed;
    st.stats.baseReuses = (st.stats.baseReuses || 0) + 1;
    if (stages) stages.renderStage("reuse-base-overlay", elapsed);
    return true;
  }
  const wideKey = st => st.overlayWorld ? st.overlayKey ?? "" : null;
  // The world-sized part of the overlay (a zoom gesture scales it), kept in st.overlayWorld.
  // strip: a pan's uncovered strip (scrollOverlay; the caller clips and clears it), not kept as the copy.
  function overlayWorld(I, st, doc, defs, opts, cam, V, strip = false) {
    const [, , scale] = cam, ctx = I.ctx, S = st.scene, c = S.cache, sel = opts.selected, ids = opts.selectedIds, viewport = V.viewport;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    if (!strip) { ctx.clearRect(0, 0, I.canvas.width, I.canvas.height); st.overlayV = {top: V.top, active: V.active, o2: V.o2}; }
    I.boardTransform();
    let drew = false;
    // Fault "selection": selected copper drawn again above everything (the experiment's old layering).
    if (fault("selection") && (opts.selected != null || opts.selectedIds?.size)) {
      drew = true;
      const byId = S.byId || (S.byId = new Map(c.all.map(i => [i.id, i]))), list = [...new Set([...(opts.selectedIds || []), opts.selected])].map(id => byId.get(id)).filter(i => i && !twoD(i));
      I.drawBoard(ctx, list, doc, defs, scale, V.o2, null, viewport, null);
    }
    // Selection boxes above the layered geometry. Text and track handles stay with their layers.
    if (sel != null || ids?.size) {
      const byId = S.byId || (S.byId = new Map(c.all.map(i => [i.id, i])));
      const parts = [], pad = 2 / scale;
      let boxed = false;
      const visit = id => {
        const i = byId.get(id);
        if (i?.kind === "part") { parts.push(i); return; }
        const lettered = i && S.textBoxes?.get(id);
        if (!i || twoD(i) && !lettered || !PCB.visible(boardLayer(i), i, opts)) return;
        if (lettered || i.kind === "via" || i.kind === "pad") {
          const b = lettered || G.Waffle.bounds(G.Waffle.itemPoints(i, null, "pcb"));
          if (!b) return;
          if (viewport && (b[2] + pad < viewport[0] || b[0] - pad > viewport[2] || b[3] + pad < viewport[1] || b[1] - pad > viewport[3])) return;
          if (!boxed) {
            boxed = true; drew = true;
            ctx.save(); ctx.globalAlpha *= .7; ctx.strokeStyle = PCB.system.selection; ctx.lineWidth = 1 / scale;
            ctx.beginPath();
          }
          ctx.rect(b[0] - pad, b[1] - pad, b[2] - b[0] + pad * 2, b[3] - b[1] + pad * 2);
        }
      };
      if (ids?.size) for (const id of ids) visit(id);
      if (sel != null && !ids?.has(sel)) visit(sel);
      if (boxed) { ctx.stroke(); ctx.restore(); }
      if (parts.length) {
        drew = true;
        I.drawBoard(ctx, parts, doc, defs, scale, {...V.o2, partBoxesOnly: true}, null, viewport, null);
      }
    }
    // Board Planning (key 1): region tints, bend lines and their labels over every layer and under the
    // connection lines, as canvas.js paints them.
    if (G.WaffleStackup?.isPlanning?.() && G.WaffleRigidFlex && !fault("planning")) {
      drew = true;
      G.WaffleRigidFlex.drawPlanning(ctx, doc, {scale, dpr: cam[6], worldToScreen: I.worldToScreen, selected: opts.planning?.selected}, defs, displayUnits());
    }
    // A zoom gesture scales this world-sized part; the screen-sized top layer is drawn again for each camera.
    if (strip) return;
    if (drew) st.overlayWorld = copyCanvas(I.ctx.canvas, st.overlayWorld); else releaseCanvas(st, "overlayWorld");
  }
  // The top 2D layer during a pan: its pixels shifted by whole device pixels (the change from the shift it
  // shows, st.ovAt), and only the strips that uncovers painted, with the camera that matches those pixels,
  // as canvas.js pans its 2D board. (X, Y): the shift from the exact frame.
  function scrollOverlay(I, st, doc, defs, opts, E, X, Y, frame) {
    const c = I.canvas, g = I.ctx, W = c.width, H = c.height, dpr = E.dpr, f = E.flipped ? -1 : 1;
    // The canvas shows something else (a zoom frame): all of it is painted for this pan's camera.
    const at = st.ovAt || [X + W, Y + H], dx = X - at[0], dy = Y - at[1];
    st.ovAt = [X, Y];
    if (!dx && !dy) return true;
    g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = "copy";
    if (Math.abs(dx) < W && Math.abs(dy) < H) g.drawImage(c, dx, dy); else g.clearRect(0, 0, W, H);
    g.restore();
    const w = E.width, h = E.height, ax = dx / dpr, ay = dy / dpr;
    // The camera these shifted pixels show.
    const cx = E.cx - X / dpr / (f * E.scale), cy = E.cy - Y / dpr / E.scale, V0 = st.overlayV;
    I.withCamera(cx, cy, E.scale, () => {
      const strips = Math.abs(dx) >= W || Math.abs(dy) >= H ? [[0, 0, w, h]] : I.exposedPanStrips(w, h, ax, ay, opts);
      g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.beginPath();
      for (const a of strips) g.rect(a[0], a[1], a[2] - a[0], a[3] - a[1]);
      g.clip(); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H);
      for (const a of strips) {
        if (V0) {
          const p = I.worldToScreen([0, 0]), sc = E.scale;
          const x0 = (a[0] - p[0]) / (f * sc), x1 = (a[2] - p[0]) / (f * sc), m = 8 / sc;
          const viewport = [Math.min(x0, x1) - m, (a[1] - p[1]) / sc - m, Math.max(x0, x1) + m, (a[3] - p[1]) / sc + m];
          // A selected object's outline can extend beyond the query's viewport. Confine each
          // draw to its own strip so translucent ink is composited only once in repaired pixels.
          if (strips.length > 1) {
            g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
            g.beginPath(); g.rect(a[0], a[1], a[2] - a[0], a[3] - a[1]); g.clip();
          }
          overlayWorld(I, st, doc, defs, opts, [cx, cy, sc], {...V0, viewport}, true);
          if (strips.length > 1) g.restore();
        }
      }
      // The screen-sized layer (net names, DRC markers, tools) once for all the strips.
      const area = strips.reduce((u, a) => [Math.min(u[0], a[0]), Math.min(u[1], a[1]), Math.max(u[2], a[2]), Math.max(u[3], a[3])]);
      I.boardTransform();
      try { overlayTop(I, doc, defs, opts, area, strips, null, frame); } finally { g.restore(); }
    });
    return true;
  }
  // Whether the world overlay painted for the exact camera, or for the wider camera built at rest, covers a view.
  // E's view (E.width x E.height) at the camera (cx, cy, scale, width, height): a resized pane keeps the centre.
  function covers(E, cx, cy, scale, flipped, width, height) {
    const k = scale / E.scale, f = flipped ? -1 : 1;
    if (k > 3) return false;
    const tx = (width - k * E.width) / 2 + f * (E.cx - cx) * scale, ty = (height - k * E.height) / 2 + (E.cy - cy) * scale;
    return tx <= .5 && ty <= .5 && tx + E.width * k >= width - .5 && ty + E.height * k >= height - .5;
  }
  function cancelWide(st) {
    if (st.wideJob) { clearTimeout(st.wideJob); st.wideJob = 0; }
    cancelSlices(st, "widePrep");
  }
  function freeWide(st) {
    cancelWide(st);
    const w = st.wide;
    st.wide = null;
    if (!w) return;
    if (w.overlay) w.overlay.width = w.overlay.height = 1;
    st.checkMemory = true;
  }
  function settleMove(I, st) { st.idle = 0; st.settling = true; repaint(I); }
  function finishMove(I) {
    const st = views.get(I);
    if (!st?.idle || !st.shown || !I.canvas.isConnected || I.canvas.inert || !visible()) return;
    clearTimeout(st.idle);
    settleMove(I, st);
  }
  // After a gesture frame: settle the camera and prepare its exact frame; inputs with no end signal wait for idle.
  function afterMove(I, st, doc, defs, opts, list, settling, gesture) {
    if (!gesture && !settling) return; // a frame while the exact one is prepared
    if (!settling) { cancelSettle(st); st.idle = setTimeout(() => settleMove(I, st), 140); return; }
    if (st.idle) clearTimeout(st.idle);
    st.idle = 0;
    const cam = I.cam();
    settleSlices(I, st, doc, defs, opts, list, "settleJob", cam, I.canvas, V => {
      // The overlay is this camera's from here: the next gesture starts from it, not the previous exact frame's.
      if (st.exact) {
        const keep = copyCanvas(I.canvas);
        try { overlayWorld(I, st, doc, defs, opts, cam, V); }
        finally { restorePixels(I.ctx, keep); keep.width = keep.height = 1; }
        st.exact = {...st.exact, cx: cam[0], cy: cam[1], scale: cam[2], width: cam[4], height: cam[5], baseKey: null}; st.drawnBaseKey = null; st.ovAt = null; releaseOverlayCopy(st);
      }
      repaint(I);
    });
  }
  // The wide copy of the world overlay for the camera (cx, cy, scale), on a canvas of its own, in idle steps
  // (settleSlices). A zoom-out gesture scales it once the exact frame's copy no longer covers the view.
  function wideLayers(I, st, doc, defs, opts, list, cx, cy, scale) {
    const E = st.exact, forOverlay = wideKey(st), c = wideCanvas(I, st);
    settleSlices(I, st, doc, defs, opts, list, "widePrep", [cx, cy, scale], c, V => {
      if (st.exact === E) publishWide(I, st, doc, defs, opts, c, E, forOverlay, cx, cy, scale, V);
    });
  }
  function wideCanvas(I, st) {
    let c = st.wideCanvas;
    if (!c) {
      c = st.wideCanvas = G.document.createElement("canvas");
      st.wideCanvasPublished = false;
    }
    G.WaffleCanvas.resizeBacking(c, I.canvas.width, I.canvas.height);
    return c;
  }
  function publishWide(I, st, doc, defs, opts, c, E, forOverlay, cx, cy, scale, V) {
    const old = st.wide, keep = I.ctx, overlayKeep = st.overlayWorld, overlayView = st.overlayV;
    st.wide = null;
    try {
      I.ctx = c.getContext("2d");
      st.overlayWorld = old?.overlay || null;
      I.withCamera(cx, cy, scale, () => overlayWorld(I, st, doc, defs, opts, I.cam(), V));
      st.wide = {...E, cx, cy, scale, overlay: st.overlayWorld, forOverlay};
    } finally {
      I.ctx = keep; st.overlayWorld = overlayKeep; st.overlayV = overlayView;
    }
    // Give back the initial idle backing once. A later build reuses the regrown canvas.
    if (st.wideCanvas === c && !st.wideCanvasPublished) {
      st.wideCanvasPublished = true;
      if (!old && !st.widePrep) c.width = 0;
    }
    st.checkMemory = true;
    st.stats.wideBuilds = (st.stats.wideBuilds || 0) + 1;
  }
  // A gesture frame zooming out past every retained copy of the world overlay. An exact frame for the live
  // camera covers only that camera, so each following outward step would need another; paint the overlay for
  // twice the area at once instead, as the idle wide copy does. Later outward steps scale it until it is
  // exhausted: one build per halving of the scale rather than one per gesture frame.
  // False when it failed: the caller draws the exact frame.
  function wideNow(I, st, doc, defs, opts, list, cx, cy, scale) {
    try {
      const E = st.exact, forOverlay = wideKey(st), c = wideCanvas(I, st);
      cancelWide(st);
      let V = null;
      I.withCamera(cx, cy, scale, () => { V = scope(I, st, doc, defs, opts, I.cam(), list, false); });
      publishWide(I, st, doc, defs, opts, c, E, forOverlay, cx, cy, scale, V);
      return true;
    } catch (e) {
      // Only the wide copy is lost: the gesture frame is drawn exactly, as without one.
      st.checkMemory = true;
      G.console?.warn?.("GPU board renderer: wider zoom overlay not built:", e);
      return false;
    }
  }
  // Whether the view's memory leaves room for a wide copy's canvas. memory() trims pour alternates before a
  // wide copy.
  function wideNowFits(I, st, doc) {
    return bytesOf(st) + backingBytes(st) - (st.stats.pourCacheBytes || 0) <= capBytes();
  }
  // After an exact frame, once the view has been still for 250 ms (never during a drag or gesture).
  function scheduleWide(I, st, doc, defs, opts, list) {
    if (!canPrepaintWide(I)) { cancelWide(st); return; }
    if (st.wideJob) clearTimeout(st.wideJob);
    st.wideJob = 0;
    if (opts.transientGeometry || !st.overlayWorld) return;
    const E = st.exact;
    function ready() {
      const w = st.wide;
      return w && w.cx === E.cx && w.cy === E.cy && w.scale === E.scale * .5 && wideFits(st, E, doc, E.rev, list);
    }
    if (ready()) return;
    st.wideJob = setTimeout(() => {
      st.wideJob = 0;
      if (views.get(I) !== st || st.exact !== E || st.lost || !st.shown || !visible() || !canPrepaintWide(I) || ready()) return;
      wideLayers(I, st, doc, defs, opts, list, E.cx, E.cy, E.scale * .5);
    }, 250);
  }
  function wideFits(st, E, doc, rev, list) {
    const w = st.wide;
    return !!w && w.doc === doc && w.rev === rev && w.flipped === E.flipped && w.width === E.width && w.height === E.height && w.dpr === E.dpr &&
      w.forOverlay === wideKey(st);
  }
  // True while the overlays above a GPU frame are drawn (on the 2D canvas the GPU path also uses as
  // scratch): drc-markers.js then draws its markers directly.
  let overlays = false;

  function releaseCanvas(st, key) {
    if (st[key]) { st[key].width = st[key].height = 1; st[key] = null; }
  }
  function copyCanvas(c, copy) {
    copy ||= c.ownerDocument.createElement("canvas");
    G.WaffleCanvas.resizeBacking(copy,c.width,c.height);
    const g = copy.getContext("2d"); g.globalCompositeOperation = "copy"; g.drawImage(c, 0, 0);
    return copy;
  }
  function restorePixels(g, copy, w, y, h) {
    g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = "copy";
    if (READBACK && h) {
      g.beginPath(); g.rect(0, y, w, h); g.clip();
      g.drawImage(copy, 0, 0, w, h, 0, y, w, h);
    } else g.drawImage(copy, 0, 0);
    g.restore();
  }
  function releaseOverlayCopy(st) { releaseCanvas(st, "overlayCopy"); }
  // Only move the overlay's pixels. The canvas itself receives pointer events and its
  // bounding rectangle is the coordinate system for every editor tool.
  function moveOverlay(I, st, k, tx, ty) {
    const c = I.canvas;
    st.overlayCopy ||= copyCanvas(c);
    const g = I.ctx;
    g.save(); g.setTransform(k, 0, 0, k, tx, ty);
    g.globalAlpha = 1; g.globalCompositeOperation = "copy";
    g.drawImage(st.overlayCopy, 0, 0); g.restore();
  }
  // canvas.js render() hook: true when this frame was drawn here.
  // gesture: canvas.js says only the camera moved since the last frame (pan, wheel or pinch zoom).
  function render(I, doc, defs, opts, gesture, frame) {
    // Editor frames only (the active pane's carry reuseBase, the other split pane's editorPane): print, PDF,
    // diff, previews and thumbnails stay on the 2D renderer.
    if (!visible()) return false;
    if (!I.canvas?.isConnected) {
      cancelPreparation(I);
      if (views.has(I)) destroy(I);
      return false;
    }
    if (doc.kind !== "pcb" || !opts || !("reuseBase" in opts || opts.editorPane)) {
      cancelPreparation(I);
      if (views.has(I)) hide(I);
      return false;
    }
    const choice = decision(!failed && force == null);
    if (!wanted(choice)) { cancelPreparation(I); hide(I); return false; }
    // Power and strictness are set when the context is created.
    const current = views.get(I), strict = force !== true && choice?.mode !== "gpu";
    if (current && (current.powerPreference !== (choice?.powerPreference || "low-power") || current.strict !== strict)) destroy(I);
    // Views whose canvas left the page (a closed split pane) give their context and idle job back.
    for (const V of views.keys()) if (V !== I && !V.canvas?.isConnected) destroy(V);
    for (const V of preparing.keys()) if (V !== I && !V.canvas?.isConnected) cancelPreparation(V);
    const queued = preparing.get(I);
    if (queued && queued.doc !== doc) cancelPreparation(I);
    else if (queued?.wait && gesture) queued.wait.moved = now();
    // The 2D renderer keeps drawing until GPU preparation can use a quiet interval.
    // Exact renders (noReuse: tests, benchmarks) build at once.
    if (!views.has(I) && !opts.noReuse) {
      if (!preparing.has(I)) {
        const host = G.WaffleNavHost, idle = G.WaffleIdle;
        const active = () => {
          if (!visible() || !I.canvas?.isConnected || I.cache?.doc !== doc || !wanted()) return false;
          const panes = host?.panes?.();
          // A covered pane (the 3D view over it) does not prepare: the next 2D frame, once it shows again, queues it anew.
          return !panes || panes.some(p => p.canvas === I.canvas && !p.covered && p.docId === (I.cache?.panel?.root.id ?? doc.id));
        };
        // since: when this preparation was first asked for. moved: the last camera gesture frame since.
        const wait = {since: now(), moved: -Infinity};
        const queue = () => {
          const id = idle ? idle.idle(prepare) : setTimeout(prepare, 0);
          preparing.set(I, {doc, wait, cancel: idle ? () => idle.cancel(id) : () => clearTimeout(id)});
        };
        const prepare = deadline => {
          preparing.delete(I);
          if (!active()) return;
          const folder = host?.folderProject?.();
          // Do not keep requesting idle callbacks while the native writer runs.
          if (folder?.pendingWrites > 0) {
            const isCurrent = () => active() && host.folderProject() === folder;
            const offSave = folder.on(event => {
              if (event !== "saving" || folder.pendingWrites > 0) return;
              cancelPreparation(I);
              if (isCurrent()) queue();
            });
            const checkPane = () => { if (!isCurrent()) cancelPreparation(I); };
            const offPane = ["document", "panes", "replace"].map(event => host.on?.(event, checkPane));
            preparing.set(I, {doc, wait, cancel() { offSave(); for (const off of offPane) off?.(); }});
            return;
          }
          // A deadline can expire during input. Wait for a real idle interval, but not without end: a page
          // that never offers one (an animation that keeps drawing frames in WebKit, whose idle stand-in
          // counts every frame as busy, or a saturated headless browser) would stay on the 2D renderer.
          // After START_WAIT_MS the first expired deadline outside a camera gesture or a drag prepares.
          if (deadline?.didTimeout) {
            const t = now();
            if (t - wait.since < START_WAIT_MS || t - wait.moved < START_GESTURE_MS || host?.drag?.()) { queue(); return; }
          }
          try { const s = state(I, choice); if (s) update(s, I.sync(doc, defs), opts.layer || "Top", !!opts.transientGeometry, opts.netNames !== false); } catch {}
          repaint(I);
        };
        queue();
      }
      return false;
    }
    if (preparing.has(I)) cancelPreparation(I);
    const st = state(I, choice);
    if (!st) { hide(I); return false; }
    const recorder = G.WaffleDiagnostics?.performance;
    const stages = recorder?.rendererStages ? recorder : null;
    try {
      const t0 = now(), cam = I.cam(), [, , , , width, height] = cam;
      if (!width || !height) return false;
      st.commandEpoch++;
      const c = I.sync(doc, defs), active = opts.layer || "Top";
      const cap = capBytes(), w = I.canvas.width, h = I.canvas.height, backing = w * h * 4, transient = !!opts.transientGeometry;
      if (!retryMemory(st, c, cap, w, h, t0, transient)) return false;
      if (cap !== st.checkedCap) st.checkMemory = true;
      if (w > st.maxW || h > st.maxH) return rejectMemory(I, st, doc, "the viewport exceeds the WebGL backing limit", "viewport");
      if (backing > cap) return rejectMemory(I, st, doc, memoryLimit(backing, cap), "viewport");
      if (!place(I, st, width, height, !!gesture)) return rejectMemory(I, st, doc, "the GPU could not allocate the viewport backing", "driver");
      update(st, c, active, transient, opts.netNames !== false);
      if (awaitingModules(I, st.scene)) { hide(I, st); return false; }
      const mayReuseViewport = !opts.noReuse && (gesture || st.settling ||
        opts.reuseBase && st.settleJob && st.settleJob.at === cam.join());
      if (!memory(I, st, doc, !mayReuseViewport)) return false;
      // A camera-only frame can move the world overlay with the live GPU scene when its pixels cover the new camera.
      frame ||= I.pourFrame(doc, defs, opts);
      const E = st.exact, list = frame.pours, [cx, cy, scale, flipped, , , dpr] = cam;
      // A completed wheel glide knows its final camera. Other gestures settle after 140 ms of stillness.
      // Present the retained frame first, then prepare the exact one in cancellable steps.
      let settling = (st.settling || gesture === "wheel-end") && !opts.noReuse, finishingPreview = false;
      st.settling = false;
      if (settling && E && E.cx === cx && E.cy === cy && E.scale === scale && E.width === width && E.height === height) {
        settling = false;
        finishingPreview = !!(E.wirePreview || E.pourPreview);
      }
      // An overlay-only repaint can reuse the pending camera. Artwork or visibility changes need a fresh draw.
      const pending = !gesture && !settling && opts.reuseBase && st.settleJob?.at === cam.join() && !opts.noReuse;
      // An overlay-only repaint at rest (e.g. marquee box drag, hover) reuses the exact WebGL board frame
      // whenever st.canvas still holds that settled rest frame and all base inputs are unchanged.
      if (!gesture && !settling && !st.idle && !st.settleJob && opts.reuseBase && !opts.noReuse && E && !E.wirePreview && !E.pourPreview && E.baseKey &&
          st.drawnBaseKey === E.baseKey && E.doc === doc && E.defs === defs && E.outline === doc.outline && E.scene === st.scene &&
          E.updates === st.stats.updates && E.rev === c.rev && E.pourList === list && E.bw === w && E.bh === h) {
        const bKey = baseFrameKey(st, doc, opts, cam, c, frame, list);
        if (bKey === E.baseKey) {
          const showWires = opts.showUnrouted && !opts.transientGeometry;
          const wireResult = showWires ? I.airwireConnectivity(doc, defs) ?? null : null;
          const wireList = wireResult?.airwires?.length ? wireResult.airwires : null;
          if (E.wires === wireList) return reuseBaseFrame(I, st, doc, defs, opts, cam, c, list, wireResult, frame, t0, stages);
        }
      }
      // Each exact gesture frame is a new st.exact: a refused wider build stays off until the gesture ends.
      if (settling || !gesture && !pending) st.wideNowOff = false;
      // A moving or settling camera owns these refreshes. Its last completed wide copy is still usable.
      if ((gesture || settling || pending) && (st.wideJob || st.widePrep)) cancelWide(st);
      // A resized pane is such a frame too (the editor's camera-only frame): the view's size can differ from E's.
      if (!finishingPreview && (gesture || settling || pending) && E && E.doc === doc && E.rev === c.rev && E.flipped === flipped && E.dpr === dpr && E.pourList === list &&
        !opts.noReuse) {
        st.stats.gestureScale = 1;
        const sized = E.width === width && E.height === height;
        // A pan at the exact frame's scale: the top layer moved by whole device pixels, the uncovered strips drawn.
        if (scale === E.scale && sized) {
          const f = flipped ? -1 : 1, X = Math.round(f * (E.cx - cx) * scale * dpr), Y = Math.round((E.cy - cy) * scale * dpr);
          const t1 = now();
          if (scrollOverlay(I, st, doc, defs, opts, E, X, Y, frame)) {
            const overlayEnd = stages ? now() : 0;
            draw(I, st, doc, defs, opts, cam, c, list);
            const drawEnd = stages ? now() : 0;
            if (!memory(I, st, doc)) return false;
            afterMove(I, st, doc, defs, opts, list, settling, gesture);
            const a = st.stats.acc; a.n++; a.gesture++; a.update += t1 - t0; a.gl += now() - t1;
            if (stages) {
              stages.renderStage("retained-pan-overlay", overlayEnd - t1);
              stages.renderStage("retained-pan-draw", drawEnd - overlayEnd);
            }
            return true;
          }
        }
        // The top layer is repainted or moved from its copy below: a later pan starts it afresh.
        st.ovAt = null;
        // The world overlay was painted for one camera: it can be scaled while it covers the view.
        let L = {...E, overlay: st.overlayWorld};
        if (st.overlayWorld) {
          if (!covers(E, cx, cy, scale, flipped, width, height)) L = null;
          const wide = st.wide;
          // Among complete sources, use the pixel density closest to the
          // live camera. Resampling screen-sized strokes can erase a dash.
          if (wide && (!L || Math.abs(wide.scale - scale) < Math.abs(E.scale - scale)) &&
              wideFits(st, E, doc, c.rev, list) &&
              covers(wide, cx, cy, scale, flipped, width, height)) L = wide;
          // A gesture frame, not the settling one: that frame is exact for its camera anyway. A build that
          // would not fit, failed, or that memory() gave back is not tried again in this gesture.
          if (!L && gesture && !settling && sized && scale < E.scale && !st.wideNowOff && I.canvas?.isConnected && !opts.transientGeometry) {
            const built = wideNowFits(I, st, doc) && wideNow(I, st, doc, defs, opts, list, cx, cy, scale * .5);
            if (!memory(I, st, doc)) return false;
            const w = st.wide;
            if (built && wideFits(st, E, doc, c.rev, list) && covers(w, cx, cy, scale, flipped, width, height)) L = w;
            else st.wideNowOff = true;
          }
        }
        if (L) {
          const k = scale / L.scale, f = flipped ? -1 : 1;
          st.stats.gestureScale = k;
          // L's view (its own size) scaled by k about the camera: a resize keeps the centre where it was.
          const tx = (width - k * L.width) / 2 + f * (L.cx - cx) * scale, ty = (height - k * L.height) / 2 + (L.cy - cy) * scale;
          const t1 = now();
          draw(I, st, doc, defs, opts, cam, c, list);
          const drawEnd = stages ? now() : 0;
          if (!memory(I, st, doc)) return false;
          const overlayStart = stages ? now() : 0;
          // The canvas still holds the top layer to move unless the view was resized (its backing was cleared).
          if (k === 1 && L !== st.wide && !E.exactWires && sized) moveOverlay(I, st, k, tx * dpr, ty * dpr);
          else {
            const g = I.ctx;
            g.save(); g.setTransform(k, 0, 0, k, tx * dpr, ty * dpr); g.globalAlpha = 1; g.globalCompositeOperation = "copy";
            if (L.overlay) g.drawImage(L.overlay, 0, 0); else { g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, I.canvas.width, I.canvas.height); }
            g.restore();
            I.boardTransform(); overlayTop(I, doc, defs, opts, null, undefined, null, frame);
          }
          const overlayEnd = stages ? now() : 0;
          afterMove(I, st, doc, defs, opts, list, settling, gesture);
          const a = st.stats.acc; a.n++; a.gesture++; a.update += t1 - t0; a.gl += now() - t1;
          if (stages) {
            // When a same-scale strip is abandoned, the general retained path can still copy pixels.
            const sameScale = scale === E.scale;
            stages.renderStage(sameScale ? "retained-copy-draw" : "retained-zoom-draw", drawEnd - t1);
            stages.renderStage(sameScale ? "retained-copy-overlay" : "retained-zoom-overlay", overlayEnd - overlayStart);
          }
          return true;
        }
        // Paint the live viewport when neither copy covers it.
      }
      cancelSettle(st);
      if (E && E.pourList !== list) cancelSlices(st, "widePrep");
      releaseOverlayCopy(st);
      const t1 = now(), V = scope(I, st, doc, defs, opts, cam, list), ta = now();
      if (!memory(I, st, doc)) return false;
      const showWires = opts.showUnrouted && !opts.transientGeometry;
      const wireStart = stages && showWires ? now() : 0;
      const result = showWires ? I.airwireConnectivity(doc, defs) ?? null : null;
      // A full artwork redraw during input still uses the moving airwire pass and defers pour LOD switches.
      // At rest both return to their exact representation, even on boards with no text.
      const gestureActive = gesture === true && !settling && !finishingPreview && !opts.noReuse;
      const wirePreview = !!result?.airwires?.length && gestureActive;
      const exactWires = wirePreview ? null : result?.airwires, hasWires = !!exactWires?.length;
      const drawStart = stages ? now() : 0;
      draw(I, st, doc, defs, opts, cam, c, list, result, wirePreview, gestureActive);
      const drawEnd = stages ? now() : 0;
      if (!memory(I, st, doc)) return false;
      const t2 = now();
      overlay(I, st, doc, defs, opts, cam, V, hasWires ? exactWires : null, frame);
      const pourPreview = gestureActive && !!st.pourLodDeferred, preview = wirePreview || pourPreview;
      const bKey = !preview ? baseFrameKey(st, doc, opts, cam, c, frame, list) : null;
      st.exact = {doc, defs, outline: doc.outline, scene: st.scene, updates: st.stats.updates, rev: c.rev, cx: cam[0], cy: cam[1], scale: cam[2], flipped: cam[3], width, height, bw: w, bh: h, dpr: cam[6], exactWires: hasWires, wires: hasWires ? exactWires : null, wirePreview, pourPreview, pourList: list, baseKey: bKey};
      st.drawnBaseKey = bKey;
      st.exactV = V; st.redrawBase = null;
      // The first moving frame replaces the settled wires with WebGL strokes. Starting its
      // overlay afresh keeps the stationary wires out of the scrolling tool pixels.
      st.ovAt = hasWires ? null : [0, 0];
      if (preview) afterMove(I, st, doc, defs, opts, list, false, gesture);
      else scheduleWide(I, st, doc, defs, opts, list);
      const t3 = now(), a = st.stats.acc;
      st.stats.last = {update: t1 - t0, gl: t2 - t1, overlay: t3 - t2, scope: ta - t1};
      a.n++; a.update += t1 - t0; a.gl += t2 - t1; a.overlay += t3 - t2;
      if (stages) {
        stages.renderStage("full-scope", ta - t1);
        stages.renderStage("full-airwires", showWires ? drawStart - wireStart : 0);
        stages.renderStage("full-draw", drawEnd - drawStart);
        stages.renderStage("full-overlay", t3 - t2);
      }
      return true;
    } catch (e) {
      if (st.gl.isContextLost()) { hide(I); return false; }
      G.console?.error?.("GPU board renderer off after an error:", e);
      failed = true; failReason = "an error in the GPU renderer: " + (e?.message || e);
      // A partial draw may have left stencil, scissor, or color writes in a temporary state.
      // If the renderer is retried, start with a fresh context and resources.
      destroy(I);
      return false;
    } finally {
      queueDriverMemoryProbe(I, st, doc);
    }
  }
  // What draws the board views and why: {renderer: "gpu" | "2d", reason, device, mode}.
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
    else if (st?.over) reason = st.over.reason;
    else if (!st && views.size >= MAX_VIEWS) reason = "more than " + MAX_VIEWS + " board views";
    const gpu = onScreen && wanted() && !st?.off && !st?.lost && !st?.restoring && !st?.over && (!!st?.shown || !st);
    return {renderer: gpu ? "gpu" : "2d", reason: gpu ? "" : reason, device: d.device || (onScreen && st ? stats(I)?.renderer : "") || "", mode: d.mode, forced: force};
  }
  // reset: restart the per-frame averages (acc: frames, and main-thread ms in update, GL calls, the 2D layer).
  function stats(I, reset) {
    const st = I ? views.get(I) : views.values().next().value;
    if (!st) return null;
    const a = st.stats.acc, f = v => +(v / a.n).toFixed(2);
    const avg = a.n ? {frames: a.n, update: f(a.update), gl: f(a.gl), overlay: f(a.overlay), board: f(a.board), gesture: a.gesture} : null;
    if (reset) {
      st.frameOffset = (st.frameOffset ?? 0) + a.n;
      st.retainedFrameOffset = (st.retainedFrameOffset ?? 0) + a.gesture;
      st.stats.acc = {n: 0, update: 0, gl: 0, overlay: 0, board: 0, gesture: 0};
    }
    let instances = 0, dead = 0, bytes = 0, layers = 0;
    if (st.scene) { layers = st.scene.layers.size; for (const b of bufs(st.scene)) { instances += b.n; dead += b.dead; bytes += (b.f?.byteLength || 0) + b.st.byteLength; } }
    return {...st.stats, acc: avg, exactAt: st.exact ? [st.exact.cx, st.exact.cy, st.exact.scale] : null, slicing: !!st.settleJob || !!st.widePrep, wideAt: st.wide ? st.wide.scale : null, instances, dead, instanceBytes: bytes, gpuBytes: bytesOf(st), backingBytes: backingBytes(st), layers, mode, parked: st.parked.size, lost: st.lost,
      renderer: (() => { try { const x = st.gl.getExtension("WEBGL_debug_renderer_info"); return x ? st.gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : st.gl.getParameter(st.gl.RENDERER); } catch { return ""; } })()};
  }
  function diagnosticRenderState(st) {
    return !visible() ? "paused" : failed ? "error" : st?.lost || st?.restoring ? "context-lost" :
      st?.over ? "memory-limit" : st?.off ? "disabled" : st?.shown ? "gpu" : "2d";
  }
  // Timing probes can read counters between draws without querying the driver.
  function resourceCounters(I) {
    I ??= views.keys().next().value;
    const st = views.get(I), s = st?.stats;
    if (!s) return null;
    const exact = st.exact, [cx, cy, scale, flipped, width, height, dpr] = I.cam();
    const exactCamera = !!exact && !exact.wirePreview && !exact.pourPreview && exact.doc === I.cache?.doc && exact.rev === I.cache?.rev &&
      exact.cx === cx && exact.cy === cy && exact.scale === scale && exact.flipped === flipped &&
      exact.width === width && exact.height === height && exact.dpr === dpr;
    const {pourUploads, pourUploadBytes, pourBytes, pourCacheBytes, pourCacheHits, wideBuilds,
      gridBufferAllocations, driverFenceSubmissions, driverMemoryChecks, driverMemoryCheckMs, settleWorkMs, wideWorkMs} = s;
    return {renderState:diagnosticRenderState(st), exactCamera, slicing:!!st.settleJob || !!st.widePrep,
      frames:(st.frameOffset ?? 0) + s.acc.n, retainedFrames:(st.retainedFrameOffset ?? 0) + s.acc.gesture,
      gestureScale:s.gestureScale ?? null, gridBufferAllocations, driverFenceSubmissions,
      pourUploads, pourUploadBytes, pourBytes, pourCacheBytes, pourCacheHits, driverMemoryChecks, driverMemoryCheckMs,
      settleWorkMs, wideWorkMs, wideBuilds:wideBuilds || 0};
  }
  // Shareable diagnostics read application state only. No driver, DOM readback, or render work.
  function diagnosticState(I) {
    const st = views.get(I);
    const state = diagnosticRenderState(st);
    return {state, contexts: views.size, warmupPending: preparing.size !== 0,
      losses: st?.losses ?? 0, activeBytes: st ? bytesOf(st) + backingBytes(st) : 0,
      parkedScenes: st?.parked.size ?? 0, work: st ? resourceCounters(I) : null};
  }
  // Forces the GPU to finish (benchmarks only: a readback stalls the pipeline).
  function finish(I) { const st = I ? views.get(I) : views.values().next().value; if (st && !st.lost && !st.baseReused) st.gl.readPixels(0, 0, 1, 1, st.gl.RGBA, st.gl.UNSIGNED_BYTE, new Uint8Array(4)); }
  // The two canvases composited, for pixel comparisons (benchmarks and tests), right after a render.
  function composite(I) {
    const [V, st] = I ? [I, views.get(I)] : [...views].find(([, s]) => s.shown) || [...views][0] || [];
    if (!st || !st.shown) return null;
    if (st.baseReused && st.redrawBase && st.scene && !st.lost) {
      const keptKey = st.exact?.baseKey || null;
      st.redrawBase();
      st.baseReused = false;
      st.drawnBaseKey = keptKey;
    }
    const c = G.document.createElement("canvas"), W = c.width = V.canvas.width, H = c.height = V.canvas.height;
    // The view is the bottom-left corner of the board layer's backing (place).
    const g = c.getContext("2d"); g.drawImage(st.canvas, 0, st.canvas.height - H, W, H, 0, 0, W, H); g.drawImage(V.canvas, 0, 0);
    return c;
  }
  // ------------------------------------------------------------------ CAM (Gerber / Excellon) GPU engine
  function ringArea2(flat) {
    let a = 0;
    for (let i = 0, n = flat.length; i < n; i += 2) {
      const j = (i + 2) % n;
      a += flat[i] * flat[j + 1] - flat[j] * flat[i + 1];
    }
    return a;
  }
  function reverseRing(flat) {
    for (let i = 0, j = flat.length - 2; i < j; i += 2, j -= 2) {
      const tx = flat[i], ty = flat[i + 1];
      flat[i] = flat[j]; flat[i + 1] = flat[j + 1];
      flat[j] = tx; flat[j + 1] = ty;
    }
  }
  function toNegYRing(ring) {
    const n = ring?.length || 0;
    if (n < 3) return null;
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const p = ring[i], x = p[0], y = -p[1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      out[i * 2] = x; out[i * 2 + 1] = y;
    }
    return out;
  }
  function freeCamEntry(gl, cache, entry) {
    if (!cache.entries.delete(entry)) return;
    for (const run of entry.runs) {
      free(gl, run.seg);
      free(gl, run.blob);
      for (const f of run.fans) freeFan(gl, f);
    }
    const shapes = entry.ref?.deref();
    if (shapes) cache.map.delete(shapes);
    cache.bytes = Math.max(0, cache.bytes - entry.bytes);
  }
  function beginCamFrame(gl) {
    const cache = glCamCaches.get(gl);
    if (cache) cache.frameTick = cache.tick + 1;
  }
  function pruneCamCache(gl, cache, protectTick = 0) {
    if (!cache) return;
    for (const entry of [...cache.entries]) {
      if (entry.ref && entry.ref.deref() === undefined) freeCamEntry(gl, cache, entry);
    }
    const budget = (G.__waffleCamCacheMB ?? 64) * 1048576;
    if (cache.bytes <= budget) return;
    const candidates = [...cache.entries]
      .filter(e => !protectTick || e.lastUsed < protectTick)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of candidates) {
      if (cache.bytes <= budget) break;
      freeCamEntry(gl, cache, entry);
    }
  }
  function endCamFrame(gl) {
    const cache = glCamCaches.get(gl);
    if (!cache) return;
    pruneCamCache(gl, cache, cache.frameTick);
    cache.frameTick = 0;
  }
  function freeCamCache(gl) {
    const cache = glCamCaches.get(gl);
    if (!cache) return;
    for (const entry of [...cache.entries]) freeCamEntry(gl, cache, entry);
    glCamCaches.delete(gl);
  }
  function compileCamEntry(gl, shapes) {
    let cache = glCamCaches.get(gl);
    if (!cache) glCamCaches.set(gl, cache = {map: new WeakMap(), entries: new Set(), bytes: 0, tick: 0, frameTick: 0});
    const cached = cache.map.get(shapes);
    if (cached && cache.entries.has(cached)) {
      cached.lastUsed = ++cache.tick;
      return cached;
    }
    const runs = [];
    let cur = null, batchRings = [], batchVerts = 0, bytes = 0;
    const flushBatch = () => {
      if (!batchRings.length || !cur) return;
      const f = fanOf(gl, batchRings);
      cur.fans.push(f);
      bytes += f.bytes;
      batchRings = []; batchVerts = 0;
    };
    const finishRun = () => {
      if (!cur) return;
      flushBatch();
      const tmp = {gl};
      if (cur.seg.n) { upload(tmp, cur.seg); bytes += bufferBytes(cur.seg); }
      if (cur.blob.n) { upload(tmp, cur.blob); bytes += bufferBytes(cur.blob); }
      cur = null;
    };
    for (const sh of shapes || []) {
      const dark = sh.dark !== false;
      if (!cur || cur.dark !== dark) {
        finishRun();
        cur = {dark, seg: buffer("seg"), blob: buffer("blob"), fans: []};
        runs.push(cur);
      }
      if (sh.k === "circle") {
        push(cur.blob, [sh.x, -sh.y, sh.r, sh.r, 0, 0, 0, 0, 0, 0, 0.9, 0], null, 0);
      } else if (sh.k === "capsule") {
        push(cur.seg, [sh.x1, -sh.y1, sh.x2, -sh.y2, 2 * sh.r, 0.9, 0, 0], null, 0);
      } else if (sh.rings?.length === 1) {
        const flat = toNegYRing(sh.rings[0]);
        if (!flat) continue;
        if (ringArea2(flat) < 0) reverseRing(flat);
        const vc = flat.length >> 1;
        if (batchVerts > 0 && batchVerts + vc > 60000) flushBatch();
        batchRings.push(flat);
        batchVerts += vc;
      } else if (sh.rings?.length > 1) {
        const rings = [];
        for (const r of sh.rings) {
          const flat = toNegYRing(r);
          if (flat) rings.push(flat);
        }
        if (rings.length) {
          const f = fanOf(gl, rings);
          cur.fans.push(f);
          bytes += f.bytes;
        }
      }
    }
    finishRun();
    const entry = {
      runs,
      bytes,
      ref: typeof G.WeakRef === "function" ? new G.WeakRef(shapes) : null,
      lastUsed: ++cache.tick
    };
    cache.map.set(shapes, entry);
    cache.entries.add(entry);
    cache.bytes += bytes;
    pruneCamCache(gl, cache, cache.frameTick || entry.lastUsed);
    return entry;
  }
  function freeOneCamFbo(gl, f) {
    if (!f) return;
    if (f.msaaFb) gl.deleteFramebuffer(f.msaaFb);
    if (f.colorRb) gl.deleteRenderbuffer(f.colorRb);
    if (f.stencilRb) gl.deleteRenderbuffer(f.stencilRb);
    if (f.resolveFb) gl.deleteFramebuffer(f.resolveFb);
    if (f.tex) gl.deleteTexture(f.tex);
  }
  function freeCamFbos(gl, store) {
    if (!store) return;
    for (const f of store.map.values()) freeOneCamFbo(gl, f);
    store.map.clear();
    if (store.blankTex) { gl.deleteTexture(store.blankTex); store.blankTex = null; }
    if (store.negQuad) {
      gl.deleteBuffer(store.negQuad.vbo);
      gl.deleteVertexArray(store.negQuad.vao);
      store.negQuad = null;
    }
    store.bytes = 0;
  }
  function camNegQuad(gl, store, bounds) {
    let q = store.negQuad;
    if (!q) {
      const vao = gl.createVertexArray(), vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, 32, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      q = store.negQuad = {vao, vbo, data: new Float32Array(8)};
    }
    const d = q.data;
    d[0] = bounds[0]; d[1] = -bounds[3];
    d[2] = bounds[2]; d[3] = -bounds[3];
    d[4] = bounds[0]; d[5] = -bounds[1];
    d[6] = bounds[2]; d[7] = -bounds[1];
    gl.bindBuffer(gl.ARRAY_BUFFER, q.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, d);
    return q.vao;
  }
  function camBlankTex(gl, store) {
    if (store.blankTex) return store.blankTex;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    store.blankTex = tex;
    return tex;
  }
  function camGlError(gl) {
    let oom = false, other = false;
    for (let i = 0; i < 8; i++) {
      const err = gl.getError();
      if (err === gl.OUT_OF_MEMORY) oom = true;
      else if (err === gl.NO_ERROR || err === gl.CONTEXT_LOST_WEBGL) break;
      else other = true;
    }
    return {oom, other};
  }
  function ensureCamFbo(store, gl, key, w, h) {
    store.oom = false;
    const prev = store.map.get(key);
    if (prev && prev.w === w && prev.h === h) return prev;
    if (prev) {
      store.bytes -= prev.bytes;
      freeOneCamFbo(gl, prev);
      store.map.delete(key);
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const texErr = camGlError(gl);
    if (texErr.oom) {
      gl.deleteTexture(tex);
      store.oom = true;
      return null;
    }
    const resolveFb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    let msaaFb = null, colorRb = null, stencilRb = null, samples = 0;
    const maxSamples = gl.getParameter(gl.MAX_SAMPLES) || 0;
    if (maxSamples >= 2) {
      samples = Math.min(4, maxSamples);
      msaaFb = gl.createFramebuffer();
      colorRb = gl.createRenderbuffer();
      stencilRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, colorRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, w, h);
      gl.bindRenderbuffer(gl.RENDERBUFFER, stencilRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.STENCIL_INDEX8, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, stencilRb);
      const msaaStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      const msaaErr = camGlError(gl);
      if (msaaErr.oom || msaaErr.other || msaaStatus !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteFramebuffer(msaaFb); gl.deleteRenderbuffer(colorRb); gl.deleteRenderbuffer(stencilRb);
        msaaFb = colorRb = stencilRb = null; samples = 0;
        if (msaaErr.oom) {
          gl.bindRenderbuffer(gl.RENDERBUFFER, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteFramebuffer(resolveFb); gl.deleteTexture(tex);
          store.oom = true;
          return null;
        }
      }
    }
    if (!msaaFb) {
      stencilRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, stencilRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.STENCIL_INDEX8, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, stencilRb);
      const fbStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      const fbErr = camGlError(gl);
      if (fbErr.oom || fbErr.other || fbStatus !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteRenderbuffer(stencilRb);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(resolveFb); gl.deleteTexture(tex);
        if (fbErr.oom) store.oom = true;
        return null;
      }
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const bytes = w * h * (msaaFb ? 4 + samples * 5 : 5);
    const fbo = {tex, resolveFb, msaaFb, colorRb, stencilRb, drawFb: msaaFb || resolveFb, w, h, bytes};
    store.map.set(key, fbo);
    store.bytes += bytes;
    return fbo;
  }
  function setCamCommonUniforms(gl, u, uCam, scalePx, w, h) {
    if (u.u_cam) gl.uniform4f(u.u_cam, uCam[0], uCam[1], uCam[2], uCam[3]);
    if (u.u_res) gl.uniform2f(u.u_res, w, h);
    if (u.u_scale) gl.uniform1f(u.u_scale, scalePx);
    if (u.u_kinds) gl.uniform4f(u.u_kinds, 1, 1, 1, 1);
  }
  function rasterizeCamLayer(gl, prog, fbo, entry, uCam, scalePx, w, h, negOpts = null) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.drawFb);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.stencilMask(0xff);
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    for (const run of entry?.runs || []) {
      gl.blendFunc(run.dark ? gl.ONE : gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      if (run.seg.n) {
        const p = prog.seg, u = p.u;
        gl.useProgram(p.p);
        setCamCommonUniforms(gl, u, uCam, scalePx, w, h);
        gl.uniform3f(u.u_color, 1, 1, 1); gl.uniform3f(u.u_sel, 1, 1, 1);
        gl.uniform1f(u.u_alpha, 1); gl.uniform1f(u.u_onlyLit, 0);
        gl.uniform1f(u.u_minmul, 1); gl.uniform1f(u.u_tintmul, 1); gl.uniform1f(u.u_tintOn, 0);
        gl.uniform1i(u.u_tints, 1);
        gl.bindVertexArray(run.seg.vao);
        drawSlots(gl, run.seg, 0, run.seg.n);
      }
      if (run.blob.n) {
        const p = prog.blob, u = p.u;
        gl.useProgram(p.p);
        setCamCommonUniforms(gl, u, uCam, scalePx, w, h);
        gl.uniform3f(u.u_color, 1, 1, 1); gl.uniform3f(u.u_sel, 1, 1, 1);
        gl.uniform1f(u.u_alpha, 1); gl.uniform1f(u.u_blind, 0); gl.uniform1f(u.u_viaOn, 0);
        gl.bindVertexArray(run.blob.vao);
        drawSlots(gl, run.blob, 0, run.blob.n);
      }
      if (run.fans.length) {
        const p = prog.fan, u = p.u;
        gl.useProgram(p.p);
        setCamCommonUniforms(gl, u, uCam, scalePx, w, h);
        gl.uniform4f(u.u_rgba, 1, 1, 1, 1);
        for (const f of run.fans) {
          if (!f.count) continue;
          gl.bindVertexArray(f.vao);
          gl.enable(gl.STENCIL_TEST);
          gl.disable(gl.CULL_FACE);
          gl.colorMask(false, false, false, false);
          gl.stencilMask(0xff);
          gl.stencilFunc(gl.ALWAYS, 0, 0xff);
          gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
          gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
          gl.drawElements(gl.TRIANGLES, f.count, f.indexType, 0);
          gl.colorMask(true, true, true, true);
          gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
          gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
          gl.drawArrays(gl.TRIANGLE_STRIP, f.cover, 4);
          gl.disable(gl.STENCIL_TEST);
        }
      }
    }
    if (negOpts?.negative && negOpts.store) {
      const p = prog.fan, u = p.u;
      gl.useProgram(p.p);
      setCamCommonUniforms(gl, u, uCam, scalePx, w, h);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      const k = Math.max(1e-6, uCam[2]);
      const halfW = (w / k) * 0.5 + 2 / k, halfH = (h / k) * 0.5 + 2 / k;
      const viewBounds = [uCam[0] - halfW, -uCam[1] - halfH, uCam[0] + halfW, -uCam[1] + halfH];
      if (negOpts.bounds) {
        // Exact Canvas2D source-out parity: inside bounds computes 1 - dst.a; outside bounds clears to alpha 0.
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        gl.clearStencil(0);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        gl.uniform4f(u.u_rgba, 1, 1, 1, 1);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ZERO);
        gl.bindVertexArray(camNegQuad(gl, negOpts.store, negOpts.bounds));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.stencilFunc(gl.EQUAL, 0, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        gl.stencilMask(0x00);
        gl.disable(gl.BLEND);
        gl.uniform4f(u.u_rgba, 0, 0, 0, 0);
        gl.bindVertexArray(camNegQuad(gl, negOpts.store, viewBounds));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.stencilMask(0xff);
        gl.disable(gl.STENCIL_TEST);
        gl.enable(gl.BLEND);
      } else {
        gl.disable(gl.STENCIL_TEST);
        gl.uniform4f(u.u_rgba, 1, 1, 1, 1);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ZERO);
        gl.bindVertexArray(camNegQuad(gl, negOpts.store, viewBounds));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }
    if (fbo.msaaFb) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo.msaaFb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo.resolveFb);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    return fbo.tex;
  }
  function drawCamLayerCopy(gl, prog, emptyVao, tex, color, alpha, w, h) {
    const c = rgb(color || "#ffffff"), p = prog.copy, u = p.u;
    gl.useProgram(p.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(u.u_tex, 0);
    gl.uniform1f(u.u_alpha, Math.max(0, Math.min(1, alpha)));
    gl.uniform1f(u.u_straight, 1);
    gl.uniform1f(u.u_wrap, 0);
    gl.uniform3f(u.u_xf, 1, 0, 0);
    gl.uniform2f(u.u_size, w, h);
    gl.uniform2f(u.u_tsize, w, h);
    gl.uniform4f(u.u_maskInk, c[0], c[1], c[2], 1);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function drawCamDiffComposite(gl, prog, emptyVao, texA, texB, colorMatch, colorA, colorB, matchAlpha, diffAlpha, w, h) {
    const cm = rgb(colorMatch || "#b9b9b9"), ca = rgb(colorA || "#f0706a"), cb = rgb(colorB || "#9fe0b0");
    const p = prog.camDiff, u = p.u;
    gl.useProgram(p.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texA); gl.uniform1i(u.u_texA, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texB); gl.uniform1i(u.u_texB, 1);
    gl.uniform2f(u.u_size, w, h);
    gl.uniform3f(u.u_colorMatch, cm[0], cm[1], cm[2]);
    gl.uniform3f(u.u_colorA, ca[0], ca[1], ca[2]);
    gl.uniform3f(u.u_colorB, cb[0], cb[1], cb[2]);
    gl.uniform1f(u.u_matchAlpha, Math.max(0, Math.min(1, matchAlpha)));
    gl.uniform1f(u.u_diffAlpha, Math.max(0, Math.min(1, diffAlpha)));
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }
  function renderCamOverlay(st, overlay, camX, camY, scalePx, xSign, W, H) {
    const gl = st.gl;
    if (!overlay?.layers?.length || W <= 0 || H <= 0 || W > st.maxW || H > st.maxH) return;
    const fbos = st.camFbos ||= {map: new Map(), bytes: 0, blankTex: null, oom: false};
    const prevBytes = fbos.bytes + (glCamCaches.get(gl)?.bytes || 0);
    const [ox, oy] = overlay.offset || [0, 0];
    const [rox, roy] = overlay.refOffset || [ox, oy];
    const camG = [camX - ox, camY - oy, scalePx, xSign];
    const camP = [camX - rox, camY - roy, scalePx, xSign];
    beginCamFrame(gl);
    st.prog.copy ||= program(gl, SRC.copy);
    if (overlay.mode === "mismatch") st.prog.camDiff ||= program(gl, SRC.camDiff);
    try {
      if (overlay.mode === "mismatch") {
        const fboA = ensureCamFbo(fbos, gl, "diffFboA", W, H);
        const fboB = fboA ? ensureCamFbo(fbos, gl, "diffFboB", W, H) : null;
        if (!fboA || !fboB) {
          if (fbos.oom) { st.driverOutOfMemory = true; st.checkMemory = true; }
          return;
        }
        for (const layer of overlay.layers) {
          if (!layer.shapes?.length) continue;
          const entryG = compileCamEntry(gl, layer.shapes);
          const texA = rasterizeCamLayer(gl, st.prog, fboA, entryG, camG, scalePx, W, H);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, W, H);
          if (!layer.refShapes?.length) {
            drawCamLayerCopy(gl, st.prog, st.empty, texA, overlay.colors?.gerberOnly, overlay.opacity * layer.opacity, W, H);
            continue;
          }
          const entryP = compileCamEntry(gl, layer.refShapes);
          const texB = rasterizeCamLayer(gl, st.prog, fboB, entryP, camP, scalePx, W, H);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, W, H);
          drawCamDiffComposite(gl, st.prog, st.empty, texA, texB,
            overlay.colors?.match, overlay.colors?.gerberOnly, overlay.colors?.pcbOnly,
            overlay.opacity * layer.opacity * 0.25, Math.min(1, overlay.opacity * 1.15), W, H);
        }
      } else {
        const fbo = ensureCamFbo(fbos, gl, "layerFbo", W, H);
        if (!fbo) {
          if (fbos.oom) { st.driverOutOfMemory = true; st.checkMemory = true; }
          return;
        }
        for (const layer of overlay.layers) {
          if (!layer.shapes?.length) continue;
          const alpha = overlay.opacity * layer.opacity;
          if (alpha <= 0) continue;
          const entry = compileCamEntry(gl, layer.shapes);
          const tex = rasterizeCamLayer(gl, st.prog, fbo, entry, camG, scalePx, W, H);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, W, H);
          drawCamLayerCopy(gl, st.prog, st.empty, tex, layer.color, alpha, W, H);
        }
      }
    } finally {
      endCamFrame(gl);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      for (const k of ["seg", "blob", "fan", "copy", "camDiff"]) if (st.prog[k]) st.prog[k].frame = -1;
      if (fbos.bytes + (glCamCaches.get(gl)?.bytes || 0) !== prevBytes) st.checkMemory = true;
    }
  }
  function setCamOverlay(provider) {
    camOverlayProvider = typeof provider === "function" ? provider : null;
  }
  function hasActiveCamOverlay(doc) {
    if (!camOverlayProvider || !wanted() || doc?.kind !== "pcb" || doc.panelView != null) return false;
    const hd = G.WaffleNavHost?.doc?.();
    if (hd && hd.kind !== "pcb" && doc.id === hd.id + ":view") return false;
    const activeView = [...views.values()].some(s => s.shown && !s.lost && !s.off && s.scene?.cache?.doc === doc);
    return activeView && !!camOverlayProvider(doc);
  }

  function resizeCamBacking(canvas, w, h) {
    if (G.WaffleCanvas?.resizeBacking) G.WaffleCanvas.resizeBacking(canvas, w, h);
    else if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  function hideCamSurface(surf) {
    surf.lastDraw = null;
    if (!surf.shown) return;
    if (surf.glCanvas) surf.glCanvas.style.display = "none";
    if (surf.position != null && surf.canvas) surf.canvas.style.position = surf.position;
    surf.shown = false;
  }
  function destroyCamSurfaceGl(surf) {
    hideCamSurface(surf);
    surf.lastDraw = null;
    surf.restoring = false;
    surf.lost = false;
    if (surf.gl) {
      const gl = surf.gl;
      freeCamFbos(gl, surf.fbos);
      freeCamCache(gl);
      for (const p of Object.values(surf.prog || {})) gl.deleteProgram(p.p);
      if (surf.empty) gl.deleteVertexArray(surf.empty);
      try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
    }
    surf.prog = null; surf.empty = null; surf.fbos = null;
    if (surf.glCanvas) {
      surf.glCanvas.remove();
      resizeCamBacking(surf.glCanvas, 1, 1);
    }
    surf.gl = null; surf.glCanvas = null;
  }
  function createCamSurface(canvas, opts = {}) {
    const surf = {
      canvas,
      alpha: !!opts.alpha,
      onChange: typeof opts.onChange === "function" ? opts.onChange : null,
      glCanvas: null, gl: null, prog: null, empty: null, fbos: null,
      maxW: 4096, maxH: 4096,
      shown: false, lost: false, losses: 0, restoring: false, off: "",
      powerPreference: "low-power", strict: true,
      position: canvas?.style?.position || "",
      lastDraw: null, disposed: false
    };
    camSurfaces.add(surf);

    const initSurfGl = () => {
      const gl = surf.gl;
      const [maxW, maxH] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
      const maxSurface = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
      surf.maxW = Math.min(maxW, maxSurface); surf.maxH = Math.min(maxH, maxSurface);
      surf.prog = {
        seg: program(gl, SRC.seg),
        blob: program(gl, SRC.blob),
        fan: program(gl, SRC.fan),
        copy: program(gl, SRC.copy),
        camDiff: program(gl, SRC.camDiff)
      };
      surf.empty = gl.createVertexArray();
      surf.fbos = {map: new Map(), bytes: 0, blankTex: null, oom: false};
    };
    const attachListeners = glEl => {
      glEl.addEventListener("webglcontextlost", e => {
        if (surf.disposed || surf.glCanvas !== glEl) return;
        e.preventDefault();
        surf.lost = true; surf.losses++;
        hideCamSurface(surf);
        if (surf.losses > MAX_LOSSES) surf.off = "the WebGL context was lost " + surf.losses + " times";
        surf.onChange?.();
      });
      glEl.addEventListener("webglcontextrestored", () => {
        if (surf.disposed || surf.glCanvas !== glEl || surf.off) return;
        surf.lost = false;
        surf.restoring = true;
        surf.onChange?.();
      });
    };
    const ensureContext = () => {
      if (surf.disposed || !visible() || surf.lost || surf.off) { hideCamSurface(surf); return null; }
      const choice = decision(!failed && force == null);
      if (!wanted(choice)) { hideCamSurface(surf); return null; }
      const strict = force !== true && choice?.mode !== "gpu";
      const powerPreference = choice?.powerPreference || "low-power";
      if (surf.gl && (surf.powerPreference !== powerPreference || surf.strict !== strict)) destroyCamSurfaceGl(surf);
      if (surf.restoring) {
        const old = surf.glCanvas, doc = old?.ownerDocument || surf.canvas?.ownerDocument || G.document;
        if (!old || !surf.gl || !doc) {
          destroyCamSurfaceGl(surf);
        } else {
          try {
            const made = glCanvas(doc, powerPreference, strict, surf.alpha);
            if (!made) throw Error("no WebGL2 context");
            freeCamFbos(surf.gl, surf.fbos); freeCamCache(surf.gl);
            try { surf.gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
            made.canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:none";
            old.replaceWith(made.canvas);
            resizeCamBacking(old, 1, 1);
            surf.glCanvas = made.canvas; surf.gl = made.gl; surf.shown = false;
            surf.powerPreference = powerPreference; surf.strict = strict;
            initSurfGl(); attachListeners(made.canvas);
            surf.restoring = false;
          } catch (e) {
            destroyCamSurfaceGl(surf);
            surf.off = "restoring the WebGL context failed: " + (e?.message || e);
            return null;
          }
        }
      }
      if (surf.gl) return surf.gl;
      const doc = G.document, host = canvas?.parentNode;
      if (!doc || !host || typeof G.WebGL2RenderingContext !== "function") return null;
      for (const V of [...views.keys()]) if (!V.canvas?.isConnected) destroy(V);
      for (const S of [...camSurfaces]) if (S !== surf && !S.canvas?.isConnected) S.dispose();
      try {
        const made = glCanvas(doc, powerPreference, strict, surf.alpha);
        if (!made) { failed = true; failReason = "no hardware-accelerated WebGL2 context"; return null; }
        made.canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:none";
        host.insertBefore(made.canvas, canvas);
        surf.glCanvas = made.canvas; surf.gl = made.gl;
        surf.powerPreference = powerPreference; surf.strict = strict;
        surf.position = canvas.style.position;
        initSurfGl(); attachListeners(made.canvas);
        return surf.gl;
      } catch (e) {
        failed = true; failReason = "the GPU renderer could not start: " + (e?.message || e);
        destroyCamSurfaceGl(surf);
        return null;
      }
    };
    const syncBacking = (w, h) => {
      const g = surf.glCanvas, gl = surf.gl;
      resizeCamBacking(g, w, h);
      if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) return false;
      if (!surf.shown) {
        g.style.display = "block";
        if (!surf.position && G.getComputedStyle?.(canvas)?.position === "static") canvas.style.position = "relative";
        surf.shown = true;
      }
      return true;
    };
    const render = (layers, cam, options = {}) => {
      if (!canvas || !(canvas.width > 0) || !(canvas.height > 0) || !cam) return false;
      let gl = null, framed = false;
      try {
        gl = ensureContext();
        if (!gl) return false;
        const w = canvas.width, h = canvas.height;
        if (w > surf.maxW || h > surf.maxH || !syncBacking(w, h)) { hideCamSurface(surf); return false; }
        surf.lastDraw = {kind: "render", layers, cam, options};
        const dpr = cam.dpr || 1, k = cam.scale * dpr, uCam = [cam.cx, -cam.cy, k, cam.flipped ? -1 : 1];
        const fbo = ensureCamFbo(surf.fbos, gl, "layerFbo", w, h);
        if (!fbo) { hideCamSurface(surf); return false; }
        beginCamFrame(gl); framed = true;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST);
        gl.colorMask(true, true, true, true);
        if (options.transparent) gl.clearColor(0, 0, 0, 0);
        else { const bg = rgb(options.bg || "#000000"); gl.clearColor(bg[0], bg[1], bg[2], 1); }
        gl.clear(gl.COLOR_BUFFER_BIT);
        const globalAlpha = options.alpha ?? 1;
        for (const layer of layers || []) {
          if (layer?.visible === false) continue;
          const shapes = layer?.shapes || layer?.entry?.shapes;
          const negative = !!layer?.negative;
          const bounds = layer?.bounds || options.bounds || null;
          if (!shapes?.length && !negative) continue;
          const alpha = (layer.opacity ?? 1) * globalAlpha;
          if (alpha <= 0) continue;
          const entry = shapes?.length ? compileCamEntry(gl, shapes) : null;
          const tex = rasterizeCamLayer(gl, surf.prog, fbo, entry, uCam, k, w, h, negative ? {negative: true, bounds, store: surf.fbos} : null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, w, h);
          drawCamLayerCopy(gl, surf.prog, surf.empty, tex, layer.color || "#ffffff", alpha, w, h);
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindVertexArray(null);
        return !gl.isContextLost();
      } catch (e) {
        if (!gl?.isContextLost?.()) G.console?.warn?.("GPU CAM renderer fallback:", e);
        hideCamSurface(surf);
        return false;
      } finally {
        if (framed) endCamFrame(gl);
      }
    };
    const renderDiff = (pair, cam, options = {}) => {
      if (!canvas || !(canvas.width > 0) || !(canvas.height > 0) || !cam) return false;
      let gl = null, framed = false;
      try {
        gl = ensureContext();
        if (!gl) return false;
        const w = canvas.width, h = canvas.height;
        if (w > surf.maxW || h > surf.maxH || !syncBacking(w, h)) { hideCamSurface(surf); return false; }
        surf.lastDraw = {kind: "diff", pair, cam, options};
        const dpr = cam.dpr || 1, k = cam.scale * dpr, uCam = [cam.cx, -cam.cy, k, cam.flipped ? -1 : 1];
        const bg = rgb(options.bg || "#000000");
        const shapesA = pair?.a?.shapes, shapesB = pair?.b?.shapes;
        const fboA = shapesA?.length ? ensureCamFbo(surf.fbos, gl, "diffFboA", w, h) : null;
        if (shapesA?.length && !fboA) { hideCamSurface(surf); return false; }
        const fboB = shapesB?.length ? ensureCamFbo(surf.fbos, gl, "diffFboB", w, h) : null;
        if (shapesB?.length && !fboB) { hideCamSurface(surf); return false; }
        beginCamFrame(gl); framed = true;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST);
        gl.colorMask(true, true, true, true);
        gl.clearColor(bg[0], bg[1], bg[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (shapesA?.length || shapesB?.length) {
          const texA = fboA
            ? rasterizeCamLayer(gl, surf.prog, fboA, compileCamEntry(gl, shapesA), uCam, k, w, h)
            : camBlankTex(gl, surf.fbos);
          const texB = fboB
            ? rasterizeCamLayer(gl, surf.prog, fboB, compileCamEntry(gl, shapesB), uCam, k, w, h)
            : camBlankTex(gl, surf.fbos);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, w, h);
          drawCamDiffComposite(gl, surf.prog, surf.empty, texA, texB,
            options.colorMatch, options.colorA, options.colorB,
            options.matchAlpha ?? 0.28, options.diffAlpha ?? 0.95, w, h);
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindVertexArray(null);
        return !gl.isContextLost();
      } catch (e) {
        if (!gl?.isContextLost?.()) G.console?.warn?.("GPU CAM diff fallback:", e);
        hideCamSurface(surf);
        return false;
      } finally {
        if (framed) endCamFrame(gl);
      }
    };
    const composite = () => {
      if (surf.disposed || !surf.shown || !surf.gl || surf.lost || !surf.glCanvas?.width || !surf.glCanvas?.height) return null;
      if (surf.lastDraw) {
        if (surf.lastDraw.kind === "render") render(surf.lastDraw.layers, surf.lastDraw.cam, surf.lastDraw.options);
        else renderDiff(surf.lastDraw.pair, surf.lastDraw.cam, surf.lastDraw.options);
      }
      if (!surf.shown) return null;
      const c = G.document.createElement("canvas");
      c.width = canvas.width; c.height = canvas.height;
      const g = c.getContext("2d");
      g.drawImage(surf.glCanvas, 0, 0);
      g.drawImage(canvas, 0, 0);
      return c;
    };
    const status = () => {
      const d = decision() || {mode: "auto", use: false, reason: "", device: ""};
      const onScreen = visible();
      let reason = d.reason;
      if (!onScreen) reason = "the editor window is hidden";
      else if (failed) reason = failReason;
      else if (force === false) reason = "turned off for this session";
      else if (surf.off) reason = surf.off;
      else if (surf.lost || surf.restoring) reason = "the WebGL context was lost; it is being restored";
      const gpu = onScreen && wanted() && !surf.disposed && !surf.off && !surf.lost && !surf.restoring && (!!surf.shown || !surf.gl);
      return {renderer: gpu ? "gpu" : "2d", reason: gpu ? "" : reason, device: d.device || "", mode: d.mode};
    };
    const dispose = () => {
      if (surf.disposed) return;
      surf.disposed = true;
      camSurfaces.delete(surf);
      destroyCamSurfaceGl(surf);
      surf.lastDraw = null;
    };
    return Object.freeze({render, renderDiff, composite, status, dispose});
  }

  // Drops every view's GPU state (benchmarks: the next frame is a first draw).
  function reset() {
    for (const I of preparing.keys()) cancelPreparation(I);
    for (const I of views.keys()) destroy(I);
    for (const s of camSurfaces) { destroyCamSurfaceGl(s); s.onChange?.(); }
  }
  // Tests: lose (and restore) a view's context as a driver reset would.
  function loseContext(I, restoreAfterMs) {
    const st = I ? views.get(I) : views.values().next().value, x = st?.gl.getExtension("WEBGL_lose_context");
    if (!x) return false;
    x.loseContext();
    if (restoreAfterMs != null) setTimeout(() => { try { x.restoreContext(); } catch {} }, restoreAfterMs);
    return true;
  }
  // Surgical eviction of a closed project's documents (including projected panel views)
  // without disturbing parked scenes of other open projects.
  function evictDocuments(I, docs) {
    if (!docs?.length) return;
    const ranker = gpuRanker();
    if (ranker) {
      for (const d of docs) {
        const k = docKey(d);
        if (k) ranker.forget(k);
      }
    }
    const set = new Set(docs);
    const matches = d => !!d && (set.has(d) || set.has(G.WafflePanel?.projectionOf?.(d)?.root));
    const queued = preparing.get(I);
    if (queued && matches(queued.doc)) cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    for (const [cache, scene] of [...st.parked]) {
      if (matches(cache?.doc)) {
        freeScene(st, scene);
        st.parked.delete(cache);
      }
    }
    const activeMatched = !!(st.scene && matches(st.scene.cache?.doc));
    if (activeMatched) {
      freeScene(st, st.scene); st.scene = null; hide(I, st);
    }
    const exactMatched = !!(st.exact && matches(st.exact.doc));
    if (exactMatched) { cancelSettle(st); dropExact(st); }
    if (activeMatched || exactMatched || (st.wide && matches(st.wide.doc))) freeWide(st);
    if (st.revealCopy && matches(st.revealCopy.doc)) releaseRevealCopy(st);
    if (st.over && matches(st.over.doc)) st.over = null;
    if (st.memoryRetry && matches(st.memoryRetry.doc)) st.memoryRetry = null;
    if (st.driverMemoryProbe && matches(st.driverMemoryProbe.doc)) cancelDriverMemoryProbe(st);
    const evictedRegions = new Set();
    for (const d of docs) {
      for (const region of d?.pcbDrawing?.pours || []) evictedRegions.add(region);
    }
    if (st.pours) {
      for (const [region, entry] of [...st.pours]) {
        if (evictedRegions.has(region) || matches(entry.doc)) {
          evictedRegions.add(region);
          dropPour(st, region, entry);
        }
      }
    }
    if (st.pourAlternates) {
      for (const [region, alt] of [...st.pourAlternates]) {
        if (evictedRegions.has(region) || matches(alt.doc)) {
          evictedRegions.add(region);
          freePourFan(st, takePourAlternate(st, region)?.fan);
        }
      }
    }
    if (st.pourList && evictedRegions.size && st.pourList.some(r => evictedRegions.has(r))) st.pourList = null;
  }
  return Object.freeze({render, damage, stats, resourceCounters, canDeferPourLODRedraw, diagnosticState, status, finish, finishMove, composite, reset, release: destroy, evictDocuments, refresh, pause, loseContext, overlays: () => overlays,
    createCamSurface, setCamOverlay, hasActiveCamOverlay,
    hasView: I => views.has(I), enabled: () => wanted(), failed: () => failed,
    // enable(true / false) overrides the preference for this session (tests and benchmarks); enable(null) follows it again.
    enable(v) { failed = false; failReason = ""; force = v == null ? null : !!v; refresh(); },
    mode(m) { if (m === "journal" || m === "prints") { mode = m; for (const st of views.values()) { freeScene(st, st.scene); st.scene = null; for (const S of st.parked.values()) freeScene(st, S); st.parked.clear(); } } return mode; }});
})();
