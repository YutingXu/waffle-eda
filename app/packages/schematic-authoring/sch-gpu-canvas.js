"use strict";
// WaffleCanvasGPUSchematic: WebGL2 hybrid renderer for editor schematic views (lazy; Option A — Pure Engineering Paper).
// Shares Preferences › Display and energy › Renderer (WaffleCanvasGPUPref) and WebGL2 underlay lifecycle
// (WaffleCanvasGPUCore) with canvas-gpu.js. Print, PDF, SVG, diff views, previews, thumbnails, rotated views,
// headless/MCP and "2d" mode stay on 2D.
globalThis.WaffleCanvasGPUSchematic = (() => {
  const G = globalThis, Core = G.WaffleCanvasGPUCore, Emit = G.WaffleSchGPUEmit;
  const now = () => G.performance?.now?.() ?? Date.now();
  const CAP_MB = 256, TEX_CAP_MB = 96, MAX_VIEWS = Core.MAX_VIEWS, MAX_LOSSES = Core.MAX_LOSSES, MAX_TEX = 2048;
  const MAX_PARKED = 3, COMPACT_MIN = 256, SETTLE_DELAY_MS = 140, SETTLE_BUDGET_MS = 4;
  const TIERS = [1, 2, 4, 8, 16, 32, 64], TIER_HYST = 0.92;
  const PIN_FADE_HIGH = 3.8 / 2.032, PIN_FADE_LOW = 2.4 / 2.032;
  const EMPTY_SET = new Set();

  let force = null, failed = false, failReason = "", themeEpoch = 0, nextDocUid = 0;
  const views = new Map(), preparing = new Map(), docUids = new WeakMap();
  const docUid = d => { if (!d || typeof d !== "object") return 0; let id = docUids.get(d); if (!id) docUids.set(d, id = ++nextDocUid); return id; };
  const elemKey = v => (v && typeof v === "object") ? ("@" + (v.id ?? docUid(v))) : String(v);
  function setToken(s) {
    if (!s?.size) return "";
    if (s.size <= 32) {
      const a = [];
      for (const v of s) a.push(elemKey(v));
      a.sort();
      return s.size + ":" + a.join(",");
    }
    let sum1 = 0, xor1 = 0, sum2 = 0, xor2 = 0;
    for (const v of s) {
      const [h1, h2] = WaffleGeometry.fnvDjb2(elemKey(v));
      sum1 = (sum1 + h1) >>> 0; xor1 = (xor1 ^ h1) >>> 0;
      sum2 = (sum2 + h2) >>> 0; xor2 = (xor2 ^ h2) >>> 0;
    }
    return s.size + ":" + sum1.toString(36) + "," + xor1.toString(36) + "," + sum2.toString(36) + "," + xor2.toString(36);
  }
  const visible = () => Core.visible();
  const decision = (probe = false) => WaffleCanvasGPUPref.decision(probe);
  const wanted = (choice = decision()) => !failed && (force ?? choice?.use === true);
  const capBytes = () => (G.__waffleSchGpuCapMB || CAP_MB) * 1048576;
  const texCapBytes = () => (G.__waffleSchGpuTexCapMB || TEX_CAP_MB) * 1048576;
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const boxesOverlap = (a, b) => a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  const finiteBox = b => Array.isArray(b) && b.length >= 4 && Number.isFinite(b[0]) && Number.isFinite(b[1]) && Number.isFinite(b[2]) && Number.isFinite(b[3]);
  const repaint = (I, cameraChanged = false) => {
    if (!visible()) return;
    if (I?.repaint) I.repaint(cameraChanged);
    else WaffleNavHost.redraw(true);
  };
  G.addEventListener?.("atrium-theme", () => { themeEpoch++; });

  // ------------------------------------------------------------------ lean WebGL2 shaders
  // State byte in i_st: -1 hidden/dead, bit 0 (1) selected/hot, bit 1 (2) compile-masked (0.3 alpha).
  const CLIP = "uniform vec4 u_cam;uniform vec2 u_res;\n" +
    "vec4 clip(vec2 w){vec2 d=(w-u_cam.xy)*u_cam.z+u_res*.5;return vec4(d.x/u_res.x*2.-1.,1.-d.y/u_res.y*2.,0.,1.);}\n";
  const SRC = {
    grid: [Core.FULLSCREEN_VS,
      Core.HEAD + `uniform vec4 u_cam,u_rect,u_gridCfg;uniform vec2 u_res;uniform vec3 u_ws,u_paper,u_grid;uniform float u_infinite,u_dotPx;out vec4 o;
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
    seg: [Core.HEAD + CLIP + `layout(location=0)in vec4 i_seg;layout(location=1)in vec2 i_w;layout(location=2)in vec4 i_rgba;layout(location=3)in float i_st;
out vec2 v_uv;flat out float v_len,v_hw,v_st;flat out vec4 v_rgba;
void main(){
  vec2 a=i_seg.xy,d=i_seg.zw-a;float len=length(d);vec2 t=len>0.?d/len:vec2(1.,0.),n=vec2(-t.y,t.x);
  float hw=.5*max(i_w.x,i_w.y/u_cam.w),e=hw+1.5/u_cam.z;
  float along=(gl_VertexID&1)==1?len+e:-e,side=(gl_VertexID&2)==2?1.:-1.;
  v_uv=vec2(along,side*e);v_len=len;v_hw=hw;v_st=i_st;v_rgba=i_rgba;
  gl_Position=i_st<-.5?vec4(2.,2.,2.,1.):clip(a+t*along+n*side*e);
}`, Core.HEAD + `in vec2 v_uv;flat in float v_len,v_hw,v_st;flat in vec4 v_rgba;uniform vec4 u_cam;uniform vec3 u_sel;out vec4 o;
void main(){
  float px=1./u_cam.z,c=clamp(.5-(length(vec2(v_uv.x-clamp(v_uv.x,0.,v_len),v_uv.y))-v_hw)/px,0.,1.);
  float a=c*v_rgba.a*(v_st>1.5?.3:1.);if(a<=0.)discard;
  vec3 rgb=mod(v_st,2.)>.5?u_sel:v_rgba.rgb;
  o=vec4(rgb*a,a);
}`],
    tri: [Core.HEAD + CLIP + `layout(location=0)in vec2 a_p;layout(location=1)in vec4 a_rgba;layout(location=2)in float a_st;
flat out vec4 v_rgba;flat out float v_st;
void main(){v_rgba=a_rgba;v_st=a_st;gl_Position=a_st<-.5?vec4(2.,2.,2.,1.):clip(a_p);}`,
      Core.HEAD + `flat in vec4 v_rgba;flat in float v_st;out vec4 o;
void main(){float a=v_rgba.a*(v_st>1.5?.3:1.);if(a<=0.)discard;o=vec4(v_rgba.rgb*a,a);}`],
    quad: [Core.HEAD + CLIP + `uniform vec4 u_rect;out vec2 v_uv;
void main(){vec2 c=vec2((gl_VertexID&1)==1?1.:0.,(gl_VertexID&2)==2?1.:0.);v_uv=c;gl_Position=clip(vec2(mix(u_rect.x,u_rect.z,c.x),mix(u_rect.y,u_rect.w,c.y)));}`,
      Core.HEAD + `in vec2 v_uv;uniform sampler2D u_tex;uniform float u_alpha;out vec4 o;
void main(){vec4 t=texture(u_tex,v_uv)*u_alpha;if(t.a<=0.001)discard;o=t;}`]
  };
  const LAYOUT = gl => ({
    seg: [[0, 4, gl.FLOAT, false, 40, 0, 1], [1, 2, gl.FLOAT, false, 40, 16, 1], [2, 4, gl.FLOAT, false, 40, 24, 1]],
    tri: [[0, 2, gl.FLOAT, false, 24, 0, 0], [1, 4, gl.FLOAT, false, 24, 8, 0]]
  });
  const bufBytes = b => b ? b.glCap * (b.stride * 4 + 1) : 0;

  // ------------------------------------------------------------------ scene lifecycle & incremental damage
  function createScene(c, lookSig, wireColorsSig) {
    return {
      cache: c, doc: c.doc, rev: c.rev, lookSig, wireColorsSig, stateKey: "",
      levels: [0, 1, 2, 3, 4, 5].map(() => ({tri: Emit.makeBuf("tri"), seg: Emit.makeBuf("seg")})),
      backdropSeg: Emit.makeBuf("seg"), backdropTri: Emit.makeBuf("tri"), wireBandSeg: Emit.makeBuf("seg"),
      recs: new Map(), bandRecs: new Map(), textState: new Map(), itemMeta: new Map(),
      hotIds: new Set(), hiddenIds: new Set(), maskedSet: null, compileMasks: new Set(),
      reactiveCards: new Set(), calloutTargets: new Map(), gestureMembers: new Map(), gestureBoxes: new Map(),
      cardCount: 0, calloutCount: 0, hasMarkup: false, prevHidden: false, tbCorner: null,
      pending: null, pinRev: 0, labelRev: 0, chromeRev: 0, clustersRev: -1, clusters: null
    };
  }
  function sceneBufs(S) {
    const out = [S.backdropSeg, S.backdropTri, S.wireBandSeg];
    for (const L of S.levels) out.push(L.tri, L.seg);
    return out;
  }
  function freeScene(gl, S) {
    if (!S) return;
    for (const b of sceneBufs(S)) Core.freeSimpleBuffer(gl, b);
    S.recs.clear(); S.bandRecs.clear(); S.textState.clear(); S.itemMeta.clear();
    S.hotIds.clear(); S.hiddenIds.clear(); S.compileMasks.clear(); S.reactiveCards.clear();
    S.calloutTargets.clear(); S.gestureMembers.clear(); S.gestureBoxes.clear();
    S.pending = null; S.clusters = null;
  }
  function indexItemMeta(S, item) {
    if (!item || item.id == null) return;
    if (S.itemMeta.has(item.id)) unindexItemMeta(S, item.id);
    const isCard = Emit.isCardItem(item), isReactive = Emit.isReactiveCard(item);
    const mk = G.WaffleMarkup, mKind = mk?.kind?.(item) || null;
    const isCallout = mKind === "callout";
    const calloutTarget = isCallout ? (item.callout?.anchor?.itemId || null) : null;
    const gestureId = mKind === "inkStroke" ? (item.ink?.gesture || null) : null;
    const isCompileMask = item.kind === "compilemask";
    const hasText = Emit.hasText(item);
    if (isCard) S.cardCount++;
    if (isReactive) S.reactiveCards.add(item.id);
    if (mKind) S.hasMarkup = true;
    if (isCallout) {
      S.calloutCount++;
      if (calloutTarget) {
        let set = S.calloutTargets.get(calloutTarget);
        if (!set) S.calloutTargets.set(calloutTarget, set = new Set());
        set.add(item.id);
      }
    }
    if (gestureId) {
      let mem = S.gestureMembers.get(gestureId);
      if (!mem) S.gestureMembers.set(gestureId, mem = new Set());
      mem.add(item);
      S.gestureBoxes.delete(gestureId);
    }
    if (isCompileMask) S.compileMasks.add(item);
    S.itemMeta.set(item.id, {isCard, isReactive, isCallout, calloutTarget, gestureId, isCompileMask, hasText, kind: item.kind, mKind, item});
  }
  function unindexItemMeta(S, id) {
    const meta = S.itemMeta.get(id);
    if (!meta) return null;
    S.itemMeta.delete(id);
    if (meta.isCard) S.cardCount = Math.max(0, S.cardCount - 1);
    if (meta.isReactive) S.reactiveCards.delete(id);
    if (meta.isCallout) {
      S.calloutCount = Math.max(0, S.calloutCount - 1);
      if (meta.calloutTarget) {
        const set = S.calloutTargets.get(meta.calloutTarget);
        if (set) { set.delete(id); if (!set.size) S.calloutTargets.delete(meta.calloutTarget); }
      }
    }
    if (meta.gestureId) {
      const mem = S.gestureMembers.get(meta.gestureId);
      if (mem) {
        mem.delete(meta.item);
        if (!mem.size) S.gestureMembers.delete(meta.gestureId);
        S.gestureBoxes.delete(meta.gestureId);
      }
    }
    if (meta.isCompileMask) S.compileMasks.delete(meta.item);
    return meta;
  }
  function gestureBox(S, gId) {
    let b = S.gestureBoxes.get(gId);
    if (b) return b;
    const mem = S.gestureMembers.get(gId);
    if (!mem?.size) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of mem) {
      const ib = S.cache.boxes.get(it);
      if (!ib) continue;
      if (ib[0] < x0) x0 = ib[0]; if (ib[1] < y0) y0 = ib[1];
      if (ib[2] > x1) x1 = ib[2]; if (ib[3] > y1) y1 = ib[3];
    }
    if (!Number.isFinite(x0)) return null;
    b = [x0, y0, x1, y1];
    S.gestureBoxes.set(gId, b);
    return b;
  }
  function mapSig(m) {
    if (!m?.size) return "";
    let s = String(m.size);
    for (const [k, v] of m) s += "|" + k + "=" + v;
    return s;
  }
  function paramSig(p) {
    if (!p || typeof p !== "object") return "";
    if (Array.isArray(p)) {
      let s = "A" + p.length;
      for (const e of p) s += "|" + (e?.name ?? "") + "=" + (e?.value ?? "");
      return s;
    }
    const keys = Object.keys(p).sort();
    let s = "O" + keys.length;
    for (const k of keys) s += "|" + k + "=" + p[k];
    return s;
  }
  function lookSignature(doc, c, H, opts) {
    const sch = WaffleSchAppearance, mk = G.WaffleMarkup, lv = mk?.localView?.(doc);
    return [
      themeEpoch, sch.paper || "", sch.workspace || "", sch.grid || "",
      sch.singleNegation() ? 1 : 0, sch.convertSpecialStrings() ? 1 : 0,
      doc.hopOvers ? 1 : 0, opts.hideRegionGuides ? 1 : 0, opts.notesDeferred ? 1 : 0,
      lv ? ((lv.visible !== false ? 1 : 0) + ":" + [...(lv.hiddenKinds || [])].sort().join(",") + ":" + [...(lv.minimized || [])].sort().join(",")) : "",
      doc.notesLayer ? (doc.notesLayer.visible !== false ? 1 : 0) : 1,
      H.variantSig?.(c.project) || "",
      opts.compiledView ? (opts.compiledView.instanceId || "") + ":" + (opts.compiledView.rev ?? "") : "",
      WaffleNavHost.units() || "",
      paramSig(opts.titleBlockParameters), paramSig(c.project?.parameters),
      mapSig(opts.liveCrossRefs),
      G.WaffleMarkup ? 1 : 0, G.WaffleSchCurves ? 1 : 0, G.WaffleRichText ? 1 : 0,
      G.WaffleMath ? 1 : 0, G.WaffleCalculationDisplay ? 1 : 0, G.WaffleCalculationSheet ? 1 : 0,
      G.WaffleWidgetCatalogue ? 1 : 0, G.WaffleNotebookImages ? 1 : 0, G.WaffleSchHarness ? 1 : 0,
      G.document?.fonts?.status || "", Math.floor(Date.now() / 86400000)
    ].join("|");
  }
  function compileMaskSig(S) {
    if (!S.compileMasks.size) return "";
    let s = "";
    for (const it of S.compileMasks) {
      s += it.id + ":" + (it.enabled !== false ? 1 : 0) + ":" + it.x + "," + it.y + "," + it.w + "," + it.h + ";";
    }
    return s;
  }
  function buildScene(st, c, defs, H, opts, lSig, wcSig) {
    const doc = c.doc;
    const S = createScene(c, lSig ?? lookSignature(doc, c, H, opts), wcSig ?? mapSig(opts.wireColors));
    const proj = c.project, hops = doc.hopOvers ? WaffleSchObjects.hops(doc) : null;
    const t0 = now();
    Emit.emitBackdropVectors(S, doc);
    for (const item of c.all) {
      indexItemMeta(S, item);
      if (Emit.isVectorItem(item)) Emit.emitItemVectors(S, item, doc, defs, H, proj, hops, opts);
    }
    for (const b of sceneBufs(S)) Emit.trimBuf(b);
    if (WaffleSchAppearance.isInfinite(doc) && c.bounds) S.tbCorner = [c.bounds[2], c.bounds[3]];
    st.stats.builds++;
    st.stats.buildMs += now() - t0;
    st.lastBaseKey = "";
    return S;
  }
  function rebuildWireBands(st, S, c, H, opts, wcSig) {
    Core.freeSimpleBuffer(st.gl, S.wireBandSeg);
    S.wireBandSeg = Emit.makeBuf("seg");
    S.bandRecs.clear();
    const hops = c.doc.hopOvers ? WaffleSchObjects.hops(c.doc) : null;
    for (const item of c.all) {
      if (item.kind === "wire") Emit.emitWireBand(S, item, c.doc, H, hops, opts.wireColors);
    }
    Emit.trimBuf(S.wireBandSeg);
    S.wireColorsSig = wcSig;
    S.stateKey = "";
    st.lastBaseKey = "";
  }
  function killItemSlots(S, id) {
    for (const map of [S.recs, S.bandRecs]) {
      const list = map.get(id);
      if (!list) continue;
      for (const [b, first, count] of list) { Emit.markBufState(b, first, count, -1); b.dead += count; }
      map.delete(id);
    }
  }
  function sceneNeedsCompaction(S, emergency = false) {
    for (const b of sceneBufs(S)) {
      if (b.n > COMPACT_MIN && (emergency ? b.dead * 4 > b.n * 3 : b.dead * 2 > b.n)) return true;
    }
    return false;
  }
  function updateScene(st, c, defs, H, opts, moving) {
    const lSig = lookSignature(c.doc, c, H, opts), wcSig = mapSig(opts.wireColors);
    let S = st.scene;
    if (!S || S.doc !== c.doc) {
      // Unpark target doc BEFORE parking S and enforcing MAX_PARKED so target is never evicted or duplicated.
      const next = st.parked.get(c.doc) || null;
      if (next) st.parked.delete(c.doc);
      if (S) {
        st.parked.set(S.doc, S);
        while (st.parked.size > MAX_PARKED) {
          const oldest = st.parked.keys().next().value;
          freeScene(st.gl, st.parked.get(oldest));
          st.parked.delete(oldest);
          invalidateDocTextures(st, oldest);
        }
      }
      st.scene = S = next;
      st.lastBaseKey = "";
      invalidateVpLayers(st);
    }
    const lookChanged = !S || S.lookSig !== lSig;
    if (!S || S.cache !== c || lookChanged) {
      freeScene(st.gl, S);
      invalidateDocTextures(st, c.doc);
      invalidateVpLayers(st);
      st.scene = S = buildScene(st, c, defs, H, opts, lSig, wcSig);
      return S;
    }
    if (S.wireColorsSig !== wcSig && S.rev === c.rev) rebuildWireBands(st, S, c, H, opts, wcSig);
    if (S.rev === c.rev) {
      if (!moving && sceneNeedsCompaction(S, false)) {
        freeScene(st.gl, S);
        st.scene = S = buildScene(st, c, defs, H, opts, lSig, wcSig);
      }
      return S;
    }
    const P = S.pending;
    S.pending = null;
    const hopWireTouched = c.doc.hopOvers && P && ([...P.changed.values(), ...P.removed.values()].some(it => it?.kind === "wire" || it?.kind === "junction"));
    if (!P || !P.ok || P.from !== S.rev || P.to !== c.rev || hopWireTouched || sceneNeedsCompaction(S, true)) {
      freeScene(st.gl, S);
      invalidateDocTextures(st, c.doc);
      invalidateVpLayers(st);
      st.scene = S = buildScene(st, c, defs, H, opts, lSig, wcSig);
      return S;
    }
    const t0 = now(), proj = c.project, mk = G.WaffleMarkup;
    let partOrCalcChanged = false, pinDirty = false, labelDirty = false, chromeDirty = false;
    for (const [id, prior] of P.removed) {
      killItemSlots(S, id);
      S.textState.delete(id);
      const prevMeta = unindexItemMeta(S, id);
      dropCardTexture(st, c.doc, id);
      if (prior?.kind === "imageMarkup" && prior.imageId) dropCardTexture(st, c.doc, prior.imageId);
      if (prevMeta?.gestureId) dropCardTexture(st, c.doc, "g:" + prevMeta.gestureId);
      else if (prior?.ink?.gesture) dropCardTexture(st, c.doc, "g:" + prior.ink.gesture);
      if (prior?.kind === "part" || prior?.calculation || prevMeta?.kind === "part") partOrCalcChanged = true;
      if (prior?.kind === "part" || prior?.kind === "compilemask" || prevMeta?.kind === "part" || prevMeta?.isCompileMask) pinDirty = labelDirty = true;
      else if (prevMeta?.hasText || (prior && Emit.hasText(prior))) labelDirty = true;
      const callouts = S.calloutTargets.get(id);
      if (callouts) { chromeDirty = true; for (const cid of callouts) dropCardTexture(st, c.doc, cid); }
      if (prevMeta?.isCallout || (prior && mk?.kind?.(prior) === "callout")) chromeDirty = true;
    }
    for (const [id, item] of P.changed) {
      killItemSlots(S, id);
      const prevMeta = unindexItemMeta(S, id);
      indexItemMeta(S, item);
      if (Emit.isVectorItem(item)) Emit.emitItemVectors(S, item, c.doc, defs, H, proj, null, opts);
      dropCardTexture(st, c.doc, id);
      if (item.kind === "imageMarkup" && item.imageId) dropCardTexture(st, c.doc, item.imageId);
      if (prevMeta?.gestureId) dropCardTexture(st, c.doc, "g:" + prevMeta.gestureId);
      if (item.ink?.gesture) dropCardTexture(st, c.doc, "g:" + item.ink.gesture);
      if (item.kind === "part" || item.calculation || prevMeta?.kind === "part") partOrCalcChanged = true;
      if (item.kind === "part" || item.kind === "compilemask" || prevMeta?.kind === "part" || prevMeta?.isCompileMask) pinDirty = labelDirty = true;
      else if (prevMeta?.hasText || Emit.hasText(item)) labelDirty = true;
      const callouts = S.calloutTargets.get(id);
      if (callouts) { chromeDirty = true; for (const cid of callouts) dropCardTexture(st, c.doc, cid); }
      if (prevMeta?.isCallout || mk?.kind?.(item) === "callout") chromeDirty = true;
    }
    if (WaffleSchAppearance.isInfinite(c.doc) && c.bounds) {
      const tb = WaffleSchAppearance.sheetOf(c.doc).titleBlock;
      if (tb && tb !== "none" && (!S.tbCorner || S.tbCorner[0] !== c.bounds[2] || S.tbCorner[1] !== c.bounds[3])) {
        S.tbCorner = [c.bounds[2], c.bounds[3]];
        chromeDirty = true;
      }
    }
    if (partOrCalcChanged) for (const rid of S.reactiveCards) dropCardTexture(st, c.doc, rid);
    if (S.wireColorsSig !== wcSig) rebuildWireBands(st, S, c, H, opts, wcSig);
    if (pinDirty) S.pinRev++;
    if (labelDirty) S.labelRev++;
    if (chromeDirty) S.chromeRev++;
    S.rev = c.rev;
    S.stateKey = "";
    st.lastBaseKey = "";
    st.stats.updates++;
    st.stats.updateMs += now() - t0;
    return S;
  }

  // ------------------------------------------------------------------ differential selection, hide & compile-mask states
  function selectionKey(doc, opts, maskSig) {
    return (opts.selected ?? "") + "|" + (opts.highlight ?? "") + "|" + (opts.editing ?? "") + "|" +
      setToken(opts.selectedIds) + "|" + setToken(opts.schematicHighlightIds) + "|" +
      setToken(opts.hidden) + "|" + setToken(opts.hide) + "|" + maskSig;
  }
  function itemHot(item, H, opts) {
    const sel = H.chosen(item, opts);
    if (item.kind === "part") return sel;
    const scoped = opts.schematicHighlightIds;
    if (scoped) return sel || scoped.has(item.id);
    if (!opts.highlight) return sel;
    const hl = opts.highlight;
    const net = item.net || opts.netByWire?.get(item.id) ||
      ((item.kind === "netlabel" || item.kind === "power" || item.kind === "port" || item.kind === "offsheet" || WaffleSchObjects.KINDS.has(item.kind)) ? item.text : "");
    return sel || net === hl;
  }
  function applyItemState(S, item, vis, hot, faint) {
    const id = item.id;
    const list = S.recs.get(id);
    if (list) {
      const val = !vis ? -1 : (hot ? 1 : 0) | (faint ? 2 : 0);
      for (const [b, first, count] of list) Emit.markBufState(b, first, count, val);
    }
    const bList = S.bandRecs.get(id);
    if (bList) {
      const bVal = !vis ? -1 : faint ? 2 : 0;
      for (const [b, first, count] of bList) Emit.markBufState(b, first, count, bVal);
    }
    if (item.kind === "part" || Emit.hasText(item)) {
      const ts = (vis ? 1 : 0) | (hot ? 2 : 0) | (faint ? 4 : 0), prev = S.textState.get(id);
      if (prev !== ts) {
        S.textState.set(id, ts);
        if (prev !== undefined) {
          if (item.kind === "part") S.pinRev++;
          S.labelRev++;
        }
      }
    }
  }
  function updateStates(st, S, doc, defs, H, opts) {
    const maskSig = compileMaskSig(S);
    const key = selectionKey(doc, opts, maskSig);
    if (S.stateKey === key) return;
    const masked = maskSig ? H.maskedIds(doc, defs) : null;
    const prevKey = S.stateKey;
    S.stateKey = key;
    S.maskedSet = masked;
    const fullScan = !prevKey || !!opts.highlight || !!opts.hidden?.size || !!S.prevHidden || !!maskSig || !!S.prevMaskSig;
    S.prevMaskSig = maskSig;
    S.prevHidden = !!opts.hidden?.size;
    if (fullScan) {
      S.hotIds.clear(); S.hiddenIds.clear();
      for (const item of S.cache.all) {
        const id = item.id, vis = H.visible(item, opts.hidden) && !opts.hide?.has(item) && opts.editing !== id;
        const hot = itemHot(item, H, opts);
        const faint = !!(masked?.has(id) && item.kind !== "junction" && !H.chosen(item, opts));
        if (!vis) S.hiddenIds.add(id);
        if (hot) S.hotIds.add(id);
        applyItemState(S, item, vis, hot, faint);
      }
      return;
    }
    // O(|changed|) differential update when only selection/editing/hide changed.
    const touched = new Set(S.hotIds);
    for (const id of S.hiddenIds) touched.add(id);
    const nextHot = new Set();
    if (opts.selected != null) { nextHot.add(opts.selected); touched.add(opts.selected); }
    if (opts.selectedIds?.size) for (const id of opts.selectedIds) { nextHot.add(id); touched.add(id); }
    if (opts.schematicHighlightIds?.size) for (const id of opts.schematicHighlightIds) { nextHot.add(id); touched.add(id); }
    if (opts.editing != null) touched.add(opts.editing);
    if (opts.hide?.size) for (const it of opts.hide) if (it?.id) touched.add(it.id);
    const byId = S.cache.byId;
    S.hotIds = nextHot;
    for (const id of touched) {
      const item = byId?.get(id);
      if (!item) continue;
      const vis = H.visible(item, opts.hidden) && !opts.hide?.has(item) && opts.editing !== id;
      const hot = itemHot(item, H, opts);
      if (!vis) S.hiddenIds.add(id); else S.hiddenIds.delete(id);
      applyItemState(S, item, vis, hot, false);
    }
  }

  // ------------------------------------------------------------------ 2×-tiered card cache & viewport layers
  function pickTier(pxPerMm) {
    for (let i = 0; i < TIERS.length; i++) if (TIERS[i] >= pxPerMm * TIER_HYST) return TIERS[i];
    return TIERS[TIERS.length - 1];
  }
  function touchTex(st, entry) {
    entry.lastFrame = st.frameNum;
    st.cardTex.delete(entry.key);
    st.cardTex.set(entry.key, entry);
  }
  function deleteTexEntry(st, entry) {
    if (!entry) return;
    if (entry.tex && st.gl) st.gl.deleteTexture(entry.tex);
    entry.tex = null;
    st.texBytes = Math.max(0, st.texBytes - (entry.bytes || 0));
    st.cardTex.delete(entry.key);
  }
  function enforceTexCap(st, limit = texCapBytes()) {
    if (st.texBytes <= limit) return;
    for (const entry of st.cardTex.values()) {
      if (st.texBytes <= limit) break;
      if (entry.lastFrame === st.frameNum) break;
      deleteTexEntry(st, entry);
      st.stats.texEvictions++;
    }
  }
  function invalidateDocTextures(st, doc) {
    const uid = docUid(doc);
    for (const entry of st.cardTex.values()) if (entry.docUid === uid) deleteTexEntry(st, entry);
  }
  function dropCardTexture(st, doc, id) {
    const p = docUid(doc) + "|c|" + id + "|";
    deleteTexEntry(st, st.cardTex.get(p + "0"));
    deleteTexEntry(st, st.cardTex.get(p + "1"));
  }
  function freeVpLayer(st, slot) {
    const v = st.vp?.[slot];
    if (!v) return;
    if (v.tex && st.gl) st.gl.deleteTexture(v.tex);
    v.tex = null; v.w = 0; v.h = 0; v.bytes = 0; v.key = ""; v.contentKey = ""; v.box = null;
  }
  function invalidateVpLayers(st, includeChrome = true) {
    if (!st.vp) return;
    if (includeChrome) { st.vp.chrome.key = ""; st.vp.chrome.contentKey = ""; }
    st.vp.pin.key = ""; st.vp.pin.contentKey = "";
    st.vp.label.key = ""; st.vp.label.contentKey = "";
  }
  function clearCardAndVpTextures(st) {
    if (st.cardTex) for (const entry of st.cardTex.values()) deleteTexEntry(st, entry);
    if (st.vp) { freeVpLayer(st, "chrome"); freeVpLayer(st, "pin"); freeVpLayer(st, "label"); }
  }
  function getScratch(st, key, w, h, docEl) {
    let c = st[key];
    if (!c) {
      try { c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : (docEl || G.document).createElement("canvas"); }
      catch { return null; /* silent: probe */ }
      st[key] = c;
    }
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  }
  const shrinkScratches = st => { for (const k of ["cardScratch", "vpScratch"]) if (st[k]) st[k].width = st[k].height = 1; };
  function uploadCanvasTexture(st, canvas, existingTex = null, sameSize = false) {
    const gl = st.gl;
    if (!gl || gl.isContextLost()) return null;
    const isNew = !existingTex;
    const tex = existingTex || gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    if (!isNew && sameSize && typeof gl.texSubImage2D === "function") {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (isNew) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    st.stats.texUploads++;
    return tex;
  }
  function buildCardTexture(st, doc, id, hot, box, tier, dpr, pad, drawFn, docEl) {
    if (!finiteBox(box)) return null;
    const maxDim = Math.min(MAX_TEX, st.maxTexSize || MAX_TEX);
    const minPad = 2 / Math.max(0.5, tier / dpr);
    const x0 = Math.min(box[0], box[2]) - Math.max(minPad, pad[0]);
    const y0 = Math.min(box[1], box[3]) - Math.max(minPad, pad[1]);
    const x1 = Math.max(box[0], box[2]) + Math.max(minPad, pad[2]);
    const y1 = Math.max(box[1], box[3]) + Math.max(minPad, pad[3]);
    const bw = x1 - x0, bh = y1 - y0;
    if (!(bw > 0 && bh > 0 && Number.isFinite(bw) && Number.isFinite(bh))) return null;
    let effTier = tier;
    if (bw * effTier > maxDim) effTier = maxDim / bw;
    if (bh * effTier > maxDim) effTier = maxDim / bh;
    const w = Math.max(1, Math.min(maxDim, Math.ceil(bw * effTier)));
    const h = Math.max(1, Math.min(maxDim, Math.ceil(bh * effTier)));
    const bytes = w * h * 4;
    if (bytesOf(st) + bytes > capBytes()) {
      enforceTexCap(st, Math.max(0, capBytes() - (bytesOf(st) - st.texBytes) - bytes));
      if (bytesOf(st) + bytes > capBytes()) { st.midFrameOverCap = true; return null; }
    }
    const sx = w / bw, sy = h / bh;
    const scratch = getScratch(st, "cardScratch", w, h, docEl), ctx = scratch?.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, w, h);
    ctx.setTransform(sx, 0, 0, sy, -x0 * sx, -y0 * sy);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    drawFn(ctx, Math.min(sx, sy) / dpr);
    const tex = uploadCanvasTexture(st, scratch);
    if (!tex) return null;
    const uid = docUid(doc), key = uid + "|c|" + id + "|" + (hot ? 1 : 0);
    const old = st.cardTex.get(key);
    if (old) deleteTexEntry(st, old);
    const entry = {key, docUid: uid, id, tex, w, h, bytes, tier, dpr, box: [x0, y0, x1, y1], lastFrame: st.frameNum};
    st.cardTex.set(key, entry); st.texBytes += bytes;
    enforceTexCap(st);
    return entry;
  }
  function cardTexture(st, doc, id, hot, box, buildTier, realTargetTier, dpr, gesture, pad, drawFn, docEl, budget) {
    const uid = docUid(doc), key = uid + "|c|" + id + "|" + (hot ? 1 : 0);
    const cur = st.cardTex.get(key);
    if (cur && cur.tex) {
      const sameDpr = cur.dpr === dpr;
      if (gesture) {
        touchTex(st, cur);
        if (!sameDpr || cur.tier !== realTargetTier) st.needsTierSettle = true;
        return cur;
      }
      if (sameDpr && (cur.tier === realTargetTier || (cur.tier > realTargetTier && cur.tier <= realTargetTier * 2))) {
        touchTex(st, cur);
        return cur;
      }
      if (budget && budget.built > 0 && now() - budget.t0 >= SETTLE_BUDGET_MS) {
        touchTex(st, cur);
        budget.more = true;
        return cur;
      }
    } else if (budget && budget.built > 0 && now() - budget.t0 >= SETTLE_BUDGET_MS) {
      budget.more = true;
      return null;
    }
    const built = buildCardTexture(st, doc, id, hot, box, buildTier, dpr, pad, drawFn, docEl);
    if (built && budget) budget.built++;
    return built;
  }
  function drawViewportLayer(I, st, slot, contentKey, camX, camY, scale, dpr, W, Ht, gesture, alpha, deferColdInGesture, hasWorkFn, drawFn) {
    const v = st.vp[slot];
    if (alpha <= 0.005) { if (v.tex) freeVpLayer(st, slot); return; }
    const vpKey = contentKey + "|" + camX + "," + camY + "," + scale + "," + dpr + "|" + W + "x" + Ht;
    if (gesture && v.contentKey === contentKey && v.box) {
      st.needsTierSettle = true;
      if (v.tex) drawQuad(st, v.tex, v.box, alpha);
      return;
    }
    if (gesture && deferColdInGesture && !v.tex) {
      st.needsTierSettle = true;
      return;
    }
    if (v.key !== vpKey) {
      if (!hasWorkFn()) { freeVpLayer(st, slot); v.key = vpKey; v.contentKey = contentKey; return; }
      const scratch = getScratch(st, "vpScratch", W, Ht, I.canvas.ownerDocument), ctx = scratch?.getContext("2d");
      if (!ctx) return;
      const k = scale * dpr;
      const wx0 = camX - W / (2 * k), wy0 = camY - Ht / (2 * k), wx1 = camX + W / (2 * k), wy1 = camY + Ht / (2 * k);
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, Ht);
      ctx.setTransform(k, 0, 0, k, W / 2 - camX * k, Ht / 2 - camY * k);
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      drawFn(ctx, scale, [wx0, wy0, wx1, wy1]);
      const sameSize = !!v.tex && v.w === W && v.h === Ht;
      const tex = uploadCanvasTexture(st, scratch, v.tex, sameSize);
      if (!tex) return;
      v.tex = tex; v.w = W; v.h = Ht; v.bytes = W * Ht * 4; v.box = [wx0, wy0, wx1, wy1]; v.key = vpKey; v.contentKey = contentKey;
    }
    if (v.tex && v.box) drawQuad(st, v.tex, v.box, alpha);
  }

  // ------------------------------------------------------------------ WebGL draw passes with program state cache
  function useProg(st, prog, selRgb) {
    const gl = st.gl;
    if (st.curProg !== prog) {
      gl.useProgram(prog.p);
      st.curProg = prog;
    }
    if (prog.frame !== st.frameNum || prog.width !== st.drawW || prog.height !== st.drawH) {
      Core.setCamUniforms(gl, prog.u, st.camX, st.camY, st.camK, st.camScale, st.drawW, st.drawH);
      if (selRgb && prog.u.u_sel) gl.uniform3f(prog.u.u_sel, selRgb[0], selRgb[1], selRgb[2]);
      prog.frame = st.frameNum; prog.width = st.drawW; prog.height = st.drawH;
    }
    return prog.u;
  }
  function drawGridPass(st, doc, opts) {
    const gl = st.gl, SCH = WaffleSchAppearance, rgba = Core.rgba;
    const p = doc.schDrawing || doc.schRestored?.sheet, inf = SCH.isInfinite(doc);
    const rect = inf ? [0, 0, 0, 0] : SCH.pageBounds(doc), scale = st.camScale, dpr = st.camDpr;
    let spacing = SCH.visibleGrid(doc), factor = 2, fade = 0, style = 0, dotPx = 1;
    if (opts.grid !== false && (inf || p?.showGrid !== false) && spacing > 0 && scale > 0) {
      while (spacing * scale < 8) spacing *= Math.abs(spacing - 0.254) < 1e-6 ? 5 : 2;
      factor = Math.abs(spacing - 0.254) < 1e-6 ? 5 : 2;
      style = doc.visibleGridStyle === "dots" ? 2 : 1;
      fade = style === 1 ? clamp01((spacing * scale - 8) / 8) : 1;
      if (style === 2) dotPx = Math.max(1, Math.round(Math.max(1 / scale, Math.min(0.12, spacing * 0.2)) * scale * dpr));
    }
    const ws = rgba(SCH.workspace), paper = rgba(inf ? SCH.paper : (p?.paper || SCH.paper)), grid = rgba(SCH.grid || "#e6e3dc");
    gl.disable(gl.BLEND);
    const u = useProg(st, st.prog.grid, null);
    gl.uniform4f(u.u_rect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform4f(u.u_gridCfg, spacing, factor, fade, style);
    gl.uniform3f(u.u_ws, ws[0], ws[1], ws[2]);
    gl.uniform3f(u.u_paper, paper[0], paper[1], paper[2]);
    gl.uniform3f(u.u_grid, grid[0], grid[1], grid[2]);
    gl.uniform1f(u.u_infinite, inf ? 1 : 0);
    gl.uniform1f(u.u_dotPx, dotPx);
    gl.bindVertexArray(st.empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    st.curVao = st.empty;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
  function drawVecBuf(st, b, selRgb) {
    if (!b?.n) return 0;
    const gl = st.gl, loc = b.kind === "seg" ? 3 : 2;
    const bytes = Core.uploadSimpleBuffer(gl, b, st.layouts[b.kind], loc, gl.BYTE, 1);
    useProg(st, st.prog[b.kind], selRgb);
    if (st.curVao !== b.vao) { gl.bindVertexArray(b.vao); st.curVao = b.vao; }
    if (b.kind === "tri") gl.drawArrays(gl.TRIANGLES, 0, b.n);
    else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.n);
    return bytes;
  }
  function drawQuad(st, tex, rect, alpha = 1) {
    if (!tex || alpha <= 0.001) return;
    const gl = st.gl, u = useProg(st, st.prog.quad, null);
    gl.uniform4f(u.u_rect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform1f(u.u_alpha, alpha);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (st.curVao !== st.empty) { gl.bindVertexArray(st.empty); st.curVao = st.empty; }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function drawCardsForLevel(I, st, items, doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, budget, noteIndexes) {
    if (!items.length) return;
    const mk = G.WaffleMarkup, notesPolicy = mk ? mk.policy(doc, opts) : null, notesDark = mk ? mk.darkPaper(opts) : false;
    const drawnGestures = new Set(), docEl = I.canvas.ownerDocument, S = st.scene, masked = S.maskedSet, scale = st.camScale;
    const noteAlpha = notesPolicy ? notesPolicy.opacity : 1;
    const shadowPad = Math.max(1.6, 8 / Math.max(0.5, scale));
    for (const item of items) {
      if (opts.editing === item.id) continue;
      const mKind = mk?.kind?.(item);
      if (mKind && (opts.notesDeferred || !notesPolicy.visible({kind: mKind, id: item.id}))) continue;
      const box = S.cache.boxes.get(item);
      if (!box || !boxesOverlap(box, viewport)) continue;
      const hot = itemHot(item, H, opts);
      const faint = !!(masked?.has(item.id) && item.kind !== "junction" && !H.chosen(item, opts));
      const quadAlpha = (mKind ? noteAlpha : 1) * (faint ? 0.3 : 1);
      if (mKind === "inkStroke" && item.ink?.gesture) {
        const gId = item.ink.gesture;
        if (drawnGestures.has(gId)) continue;
        drawnGestures.add(gId);
        const gBox = gestureBox(S, gId) || box;
        const entry = cardTexture(st, doc, "g:" + gId, false, gBox, activeTier, targetTier, dpr, gesture, [0.5, 0.5, 0.5, 0.5], (ctx, s) => {
          const op = {...notesPolicy, opacity: 1};
          H.drawItem(ctx, item, doc, defs, s, {...opts, selected: null, selectedIds: EMPTY_SET, imageViewport: gBox, leaderDrawn: true, notesPolicy: op, notesDark, noteIndexes, drawnGestures: new Set()}, false);
        }, docEl, budget);
        if (entry?.tex) drawQuad(st, entry.tex, entry.box, quadAlpha);
        continue;
      }
      const cardHot = mKind === "inkStroke" ? false : hot;
      const uid = docUid(doc), key = uid + "|c|" + item.id + "|" + (cardHot ? 1 : 0);
      const hit = st.cardTex.get(key);
      if (hit?.tex && (gesture || (hit.dpr === dpr && (hit.tier === targetTier || (hit.tier > targetTier && hit.tier <= targetTier * 2))))) {
        touchTex(st, hit);
        if (gesture && (hit.dpr !== dpr || hit.tier !== targetTier)) st.needsTierSettle = true;
        drawQuad(st, hit.tex, hit.box, quadAlpha);
        continue;
      }
      const pad = mKind === "callout" ? [shadowPad, Math.max(4.0, shadowPad + 2.4), Math.max(shadowPad, 8), shadowPad]
        : mKind === "sticky" ? [shadowPad, shadowPad, shadowPad, shadowPad] : [0, 0, 0, 0];
      const cardPolicy = mk ? {...notesPolicy, opacity: 1} : null;
      const itemOpts = {
        ...opts, selected: cardHot ? item.id : null, selectedIds: EMPTY_SET, noSelectionChrome: true,
        imageViewport: viewport, leaderDrawn: true,
        ...(mk ? {notesPolicy: cardPolicy, notesDark, noteIndexes, drawnGestures: new Set()} : null)
      };
      const entry = cardTexture(st, doc, item.id, cardHot, box, activeTier, targetTier, dpr, gesture, pad, (ctx, s) => {
        H.drawItem(ctx, item, doc, defs, s, itemOpts, false);
      }, docEl, budget);
      if (entry?.tex) drawQuad(st, entry.tex, entry.box, quadAlpha);
    }
  }

  // ------------------------------------------------------------------ WebGL context & view lifecycle via Core
  function initGl(st) {
    const gl = st.gl, t = now();
    const [maxW, maxH] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    st.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || MAX_TEX;
    st.maxW = Math.min(maxW, st.maxTexSize); st.maxH = Math.min(maxH, st.maxTexSize);
    st.prog = {
      grid: Core.program(gl, SRC.grid),
      seg: Core.program(gl, SRC.seg),
      tri: Core.program(gl, SRC.tri),
      quad: Core.program(gl, SRC.quad)
    };
    gl.useProgram(st.prog.quad.p);
    gl.uniform1i(st.prog.quad.u.u_tex, 0);
    gl.activeTexture(gl.TEXTURE0);
    st.layouts = LAYOUT(gl);
    st.empty = gl.createVertexArray();
    st.scene = null; st.parked = new Map(); st.cardTex = new Map();
    st.vp = {
      chrome: {tex: null, w: 0, h: 0, bytes: 0, key: "", contentKey: "", box: null},
      pin: {tex: null, w: 0, h: 0, bytes: 0, key: "", contentKey: "", box: null},
      label: {tex: null, w: 0, h: 0, bytes: 0, key: "", contentKey: "", box: null}
    };
    st.texBytes = 0; st.frameNum = 0; st.backingValid = false; st.needsTierSettle = false;
    st.lastTier = 0; st.gestureTier = 0; st.lastBaseKey = ""; st.budgetRaf = 0;
    st.over = null; st.memoryRetry = null; st.baseReused = false; st.redrawBase = null;
    st.stats.setupMs = now() - t;
  }
  function cancelPreparation(I) { preparing.get(I)?.cancel(); preparing.delete(I); }
  function cancelSettle(st) {
    if (st.idle) { clearTimeout(st.idle); st.idle = 0; }
    if (st.budgetRaf && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(st.budgetRaf); st.budgetRaf = 0; }
    st.needsTierSettle = false; st.gestureTier = 0;
  }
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
    cancelSettle(st);
    st.lastBaseKey = "";
    if (st.vp) { freeVpLayer(st, "chrome"); freeVpLayer(st, "pin"); freeVpLayer(st, "label"); }
    shrinkScratches(st);
    Core.hideSurface(I, st);
  }
  function destroy(I) {
    Core.destroyView(I, views, {cancelPrep: cancelPreparation, onHide: (V, st) => hide(V, st), freeGl: freeAllGlResources});
  }
  const canvasOpts = {alpha: false, stencil: false, className: "atrium-gpu-board atrium-gpu-schematic"};
  const listenOpts = {
    views, maxLosses: MAX_LOSSES,
    onLost: (I, st) => hide(I, st),
    onDisable: (I, st) => freeAllGlResources(st),
    repaint
  };
  function getState(I, choice) {
    let st = views.get(I);
    if (st) {
      if (st.lost || st.off) return null;
      if (st.restoring) {
        try {
          Core.restoreCanvas(I, st, {
            canvasOpts, listenOpts,
            clearOldState(s) { s.scene = null; s.parked?.clear(); s.cardTex?.clear(); s.texBytes = 0; s.vp = null; s.prog = null; s.empty = null; shrinkScratches(s); },
            init: initGl
          });
          st.stats.restored++;
        } catch (e) {
          st.restoring = false;
          st.off = "restoring the WebGL context failed: " + (e?.message || e);
          return null; /* silent: probe */
        }
        st.restoring = false;
      }
      return st;
    }
    const docEl = I.canvas?.ownerDocument || G.document, host = I.canvas?.parentNode;
    if (!host || !I.canvas?.isConnected) return null;
    if (!docEl || typeof G.WebGL2RenderingContext !== "function") { fail("WebGL2 is not available"); return null; }
    for (const V of [...views.keys()]) if (!V.canvas?.isConnected) destroy(V);
    if (Core.activeContextCount() >= MAX_VIEWS) return null;
    const strict = force !== true && choice?.mode !== "gpu", powerPreference = choice?.powerPreference || "low-power";
    const made = Core.createCanvas(docEl, powerPreference, strict, canvasOpts);
    if (!made) {
      if (views.size === 0) fail(strict ? "no hardware-accelerated WebGL2 context" : "WebGL2 context could not be created");
      return null;
    }
    host.insertBefore(made.canvas, I.canvas);
    st = {
      gl: made.gl, canvas: made.canvas, powerPreference, strict, position: I.canvas.style.position,
      shown: false, place: "", lost: false, losses: 0, restoring: false, off: "", idle: 0, budgetRaf: 0, listeners: null,
      stats: {builds: 0, buildMs: 0, updates: 0, updateMs: 0, texUploads: 0, texEvictions: 0, setupMs: 0, restored: 0,
        frameUpload: 0, frames: 0, gestureFrames: 0, lastMs: 0}
    };
    Core.registerContext(st);
    Core.listen(I, st, listenOpts);
    views.set(I, st);
    try { initGl(st); }
    catch (e) {
      if (views.size <= 1) fail("the GPU schematic renderer could not start: " + (e?.message || e));
      destroy(I);
      return null;
    }
    return st;
  }
  function fail(msg) {
    failed = true;
    failReason = msg;
    reset();
    repaint();
  }
  function bytesOf(st) {
    if (!st || st.off || !st.gl) return 0;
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
    }, SETTLE_DELAY_MS);
  }
  function scheduleBudgetMore(I, st) {
    if (st.budgetRaf || typeof requestAnimationFrame !== "function") return;
    st.budgetRaf = requestAnimationFrame(() => {
      st.budgetRaf = 0;
      if (st.shown && I.canvas?.isConnected && !I.canvas.inert && visible()) repaint(I, false);
    });
  }

  // ------------------------------------------------------------------ main render entry
  function drawSchematicFrame(I, st, doc, defs, opts, gesture, H, cam, baseOnly = false) {
    const gl = st.gl, W = I.canvas.width, Ht = I.canvas.height, scale = cam[2], dpr = cam[6], k = scale * dpr;
    const camX = cam[0] + (W - cam[4] * dpr) / (2 * k), camY = cam[1] + (Ht - cam[5] * dpr) / (2 * k);
    const viewport = H.artworkViewport(), targetTier = pickTier(k), SCH = WaffleSchAppearance;
    const activeTier = gesture ? (st.gestureTier || (st.gestureTier = st.lastTier || targetTier)) : (st.gestureTier = 0, st.lastTier = targetTier);
    const selRgb = Core.rgba(SCH.select), S = st.scene, uid = docUid(doc), inf = SCH.isInfinite(doc);
    const noteOpacity = S.hasMarkup && G.WaffleMarkup ? G.WaffleMarkup.policy(doc, opts).opacity : 1;
    const chromeKey = uid + "|c|" + S.chromeRev + "|" + S.lookSig + "|" + (S.calloutCount > 0 ? noteOpacity + "|" + setToken(opts.hide) : "");
    const pinKey = uid + "|p|" + S.pinRev + "|" + S.lookSig;
    const labelKey = uid + "|l|" + S.labelRev + "|" + S.lookSig;
    const pinAlpha = inf && !opts.pixelParity ? clamp01((scale - PIN_FADE_LOW) / (PIN_FADE_HIGH - PIN_FADE_LOW)) : 1;
    const camTail = "|" + camX + "," + camY + "," + scale + "," + dpr + "|" + W + "x" + Ht;
    const needPin = pinAlpha > 0.005 && !((gesture && st.vp.pin.contentKey === pinKey && st.vp.pin.box) || (gesture && !st.vp.pin.tex) || st.vp.pin.key === pinKey + camTail);
    const needLabel = !((gesture && st.vp.label.contentKey === labelKey && st.vp.label.box) || st.vp.label.key === labelKey + camTail);
    const needCards = S.cardCount > 0;
    const cardLevels = [[], [], [], [], [], []], parts = [], textItems = [];
    let cardCountVis = 0;
    if (needCards || needPin || needLabel) {
      const pred = needPin || needLabel
        ? i => ((needCards && Emit.isCardItem(i)) || Emit.hasText(i)) && H.visible(i, opts.hidden) && !opts.hide?.has(i)
        : i => Emit.isCardItem(i) && H.visible(i, opts.hidden) && !opts.hide?.has(i);
      const visibleItems = I.query(doc, defs, viewport, pred, false, opts.project);
      for (const item of visibleItems) {
        if (needCards && Emit.isCardItem(item)) { cardLevels[H.drawingOrder(item)].push(item); cardCountVis++; }
        if (needPin && item.kind === "part") parts.push(item);
        if (needLabel && Emit.hasText(item)) textItems.push(item);
      }
    }
    const budget = gesture ? null : {t0: now(), built: 0, more: false};
    const noteIndexes = new Map();
    st.camX = camX; st.camY = camY; st.camK = k; st.camScale = scale; st.camDpr = dpr;
    st.drawW = W; st.drawH = Ht; st.curProg = null; st.curVao = null;
    st.needsTierSettle = gesture && cardCountVis > 0 && activeTier !== targetTier;
    st.midFrameOverCap = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, Ht); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    let uploadBytes = 0;
    drawGridPass(st, doc, opts);
    uploadBytes += drawVecBuf(st, S.backdropTri, selRgb);
    uploadBytes += drawVecBuf(st, S.backdropSeg, selRgb);
    const p = doc.schDrawing || doc.schRestored?.sheet, sheet = inf || !p ? SCH.sheetOf(doc) : null;
    const proj = H.ownerProject(doc, opts.project);
    const tbBounds = sheet && sheet.titleBlock && sheet.titleBlock !== "none" ? SCH.titleBlockBounds(doc, defs, proj, inf ? H.drawingBounds(doc, defs, proj) : undefined) : null;
    const hasChrome = (!!tbBounds && boxesOverlap(tbBounds, viewport)) ||
      (!inf && p?.border !== false && sheet?.border !== false && p?.zones !== false && sheet?.showZones !== false) ||
      (!inf && !!p?.frame?.some(s => s.kind === "text")) || (!opts.notesDeferred && S.calloutCount > 0);
    drawViewportLayer(I, st, "chrome", chromeKey, camX, camY, scale, dpr, W, Ht, gesture, 1, false, () => hasChrome, (ctx, s, vBox) => {
      SCH.pageChrome(ctx, doc, s, vBox, proj, inf ? H.drawingBounds(doc, defs, proj) : undefined, opts.titleBlockParameters);
      const mk = S.calloutCount > 0 && !opts.notesDeferred ? G.WaffleMarkup : null;
      if (mk) mk.drawLeaders(ctx, doc, defs, {...opts, scale: s, noteIndexes, notesPolicy: mk.policy(doc, opts), notesDark: mk.darkPaper(opts)}, vBox);
    });
    const masked = S.maskedSet;
    for (let lv = 0; lv <= 5; lv++) {
      if (lv === 0 && S.cardCount > 0) drawCardsForLevel(I, st, cardLevels[0], doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, budget, noteIndexes);
      uploadBytes += drawVecBuf(st, S.levels[lv].tri, selRgb);
      if (lv === 1) uploadBytes += drawVecBuf(st, S.wireBandSeg, selRgb);
      uploadBytes += drawVecBuf(st, S.levels[lv].seg, selRgb);
      if (lv === 3) {
        drawViewportLayer(I, st, "pin", pinKey, camX, camY, scale, dpr, W, Ht, gesture, pinAlpha, true, () => parts.length > 0, (ctx, s) => {
          for (const it of parts) {
            if (opts.editing === it.id) continue;
            const faint = !!(masked?.has(it.id) && !H.chosen(it, opts));
            Emit.drawTextOnly(ctx, it, doc, defs, s, opts, H, true, itemHot(it, H, opts), faint);
          }
        });
      }
      if (lv === 4) {
        drawViewportLayer(I, st, "label", labelKey, camX, camY, scale, dpr, W, Ht, gesture, 1, false, () => textItems.length > 0, (ctx, s) => {
          for (const it of textItems) {
            if (opts.editing === it.id) continue;
            const faint = !!(masked?.has(it.id) && it.kind !== "junction" && !H.chosen(it, opts));
            Emit.drawTextOnly(ctx, it, doc, defs, s, opts, H, false, itemHot(it, H, opts), faint);
          }
        });
        if (S.cardCount > 0) drawCardsForLevel(I, st, cardLevels[4], doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, budget, noteIndexes);
      }
      if (lv === 5 && S.cardCount > 0) drawCardsForLevel(I, st, cardLevels[5], doc, defs, opts, H, viewport, activeTier, targetTier, dpr, gesture, budget, noteIndexes);
    }
    gl.bindVertexArray(null);
    st.curVao = null;
    st.stats.frameUpload = uploadBytes;
    if (baseOnly) return;
    Emit.drawTop2D(I, st, doc, defs, opts, H, cam, viewport, gesture);
    const hasHeadroom = st.canvas.width !== W || st.canvas.height !== Ht;
    if ((gesture && st.needsTierSettle) || hasHeadroom) scheduleTierSettle(I, st);
    else if (!gesture) { cancelSettle(st); if (budget?.more) scheduleBudgetMore(I, st); }
    const settled = !gesture && !budget?.more && !hasHeadroom && !st.midFrameOverCap;
    st.lastBaseKey = settled ? makeBaseKey(doc, S, opts, cam, W, Ht) : "";
    st.baseReused = false;
    st.redrawBase = settled ? () => drawSchematicFrame(I, st, doc, defs, opts, false, H, cam, true) : null;
  }
  function makeBaseKey(doc, S, opts, cam, w, h) {
    const noteOpacity = S.hasMarkup && G.WaffleMarkup ? G.WaffleMarkup.policy(doc, opts).opacity : 1;
    return docUid(doc) + "|" + S.rev + "|" + S.stateKey + "|" + S.lookSig + "|" + S.wireColorsSig + "|" + noteOpacity + "|" +
      (opts.grid !== false ? 1 : 0) + (opts.pixelParity ? 1 : 0) + (opts.noOverviewHeaders ? 1 : 0) + "|" + cam.join(",") + "|" + w + "x" + h;
  }
  function rejectCap(I, st, doc, reason, kind = "cap") {
    return Core.rejectMemory(I, st, doc, reason, capBytes(), kind, (V, s) => {
      hide(V, s);
      freeScene(s.gl, s.scene); s.scene = null;
      for (const ps of s.parked?.values() || []) freeScene(s.gl, ps);
      s.parked?.clear();
      clearCardAndVpTextures(s);
    });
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
    if (!views.has(I) && !opts.noReuse) {
      Core.queuePrepare(preparing, I, doc, {
        visible, wanted, decision: () => decision(!failed && force == null),
        prepare(curChoice) {
          const s = getState(I, curChoice), host = I.schHost?.();
          if (!s || !host) return false;
          const c = I.sync(doc, defs, opts?.project);
          updateScene(s, c, defs, host, opts, false);
          return true;
        },
        repaint
      });
      return false;
    }
    if (preparing.has(I)) cancelPreparation(I);
    const st = getState(I, choice);
    if (!st) { hide(I); return false; }
    try {
      const t0 = now(), cam = I.cam(), [, , , , width, height] = cam, w = I.canvas.width, h = I.canvas.height;
      if (!width || !height || w <= 0 || h <= 0) { hide(I, st); return false; }
      const c = I.sync(doc, defs, opts.project), cap = capBytes(), moving = gesture === true;
      const camMoved = st.over?.kind === "cap" && st.over.cx !== undefined && !moving && (st.over.cx !== cam[0] || st.over.cy !== cam[1] || st.over.scale !== cam[2]);
      if (!Core.retryMemory(st, c, cap, w, h, t0, !!opts.transientGeometry, !!camMoved)) return false;
      if (w > st.maxW || h > st.maxH) return rejectCap(I, st, doc, "the viewport exceeds the WebGL backing limit", "viewport");
      if (w * h * 4 > cap) return rejectCap(I, st, doc, Core.memoryLimit(w * h * 4, cap, "this sheet"), "viewport");
      if (!Core.place(I, st, width, height, moving, s => { s.lastBaseKey = ""; })) {
        return rejectCap(I, st, doc, "the GPU could not allocate the viewport backing", "driver");
      }
      updateScene(st, c, defs, H, opts, moving);
      updateStates(st, st.scene, doc, defs, H, opts);
      const baseKey = makeBaseKey(doc, st.scene, opts, cam, w, h);
      if (!moving && opts.reuseBase && !opts.noReuse && st.shown && st.lastBaseKey === baseKey) {
        st.baseReused = true;
        Emit.drawTop2D(I, st, doc, defs, opts, H, cam, H.artworkViewport(), false);
        st.stats.frames++; st.stats.lastMs = now() - t0;
        return !st.gl.isContextLost();
      }
      const trimCap = dropAll => {
        if (bytesOf(st) <= cap) return true;
        shrinkScratches(st);
        if (bytesOf(st) <= cap) return true;
        for (const [d, S] of [...st.parked]) { freeScene(st.gl, S); st.parked.delete(d); invalidateDocTextures(st, d); }
        enforceTexCap(st, Math.max(0, cap - (bytesOf(st) - st.texBytes)));
        if (bytesOf(st) <= cap) return true;
        if (dropAll) clearCardAndVpTextures(st);
        return bytesOf(st) <= cap;
      };
      st.frameNum++;
      if (!trimCap(true)) {
        const res = rejectCap(I, st, doc, Core.memoryLimit(bytesOf(st), cap, "this sheet"));
        if (st.over) { st.over.cx = cam[0]; st.over.cy = cam[1]; st.over.scale = cam[2]; }
        return res;
      }
      drawSchematicFrame(I, st, doc, defs, opts, moving, H, cam, false);
      if (st.midFrameOverCap || !trimCap(false)) {
        const res = rejectCap(I, st, doc, Core.memoryLimit(bytesOf(st), cap, "this sheet"));
        if (st.over) { st.over.cx = cam[0]; st.over.cy = cam[1]; st.over.scale = cam[2]; }
        return res;
      }
      st.stats.frames++; if (moving) st.stats.gestureFrames++;
      st.stats.lastMs = now() - t0;
      return !st.gl.isContextLost();
    } catch (e) {
      if (st.gl?.isContextLost?.()) { hide(I, st); return false; }
      G.console?.error?.("GPU schematic renderer off after an error:", e);
      fail("an error in the GPU schematic renderer: " + (e?.message || e));
      return false;
    }
  }

  // ------------------------------------------------------------------ public API
  function damage(I, c, delta) {
    const st = views.get(I);
    if (!st || !c || !delta) return;
    const S = st.scene?.cache === c ? st.scene : st.parked?.get(c.doc);
    if (!S || S.cache !== c) return;
    if (!S.pending) S.pending = {from: delta.from, to: delta.from, ok: true, changed: new Map(), removed: new Map()};
    const P = S.pending;
    if (!P.ok) { P.to = delta.to; return; }
    if ((!delta.known && !delta.itemsKnown) || (delta.from != null && P.to != null && delta.from !== P.to)) { P.ok = false; P.to = delta.to; return; }
    P.to = delta.to;
    for (const r of delta.removed || []) {
      const item = r && typeof r === "object" ? (r.item || r) : null, id = typeof r === "string" ? r : r?.id;
      if (id == null) continue;
      P.changed.delete(id);
      if (!P.removed.has(id)) P.removed.set(id, item);
    }
    for (const item of delta.changed || []) {
      if (!item?.id) continue;
      P.changed.set(item.id, item);
    }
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
    return Core.status(I, views, {decision, visible, wanted, failed, failReason, force, maxViews: MAX_VIEWS, noun: "schematic views"});
  }
  function stats(I, resetCounters) {
    const st = I ? views.get(I) : views.values().next().value;
    if (!st) return null;
    const vpBytes = st.vp ? (st.vp.chrome.bytes || 0) + (st.vp.pin.bytes || 0) + (st.vp.label.bytes || 0) : 0;
    const out = {
      ...st.stats, texBytes: st.texBytes, vpBytes, texCount: st.cardTex?.size ?? 0, gpuBytes: bytesOf(st),
      backingBytes: st.canvas ? st.canvas.width * st.canvas.height * 4 : 0, parked: st.parked?.size ?? 0, lost: st.lost
    };
    if (resetCounters) { st.stats.frames = 0; st.stats.gestureFrames = 0; st.stats.texUploads = 0; st.stats.texEvictions = 0; }
    return out;
  }
  function diagnosticState(I) {
    const st = views.get(I);
    const state = !visible() ? "paused" : failed ? "error" : st?.off ? "disabled" :
      st?.lost || st?.restoring ? "context-lost" : st?.over ? "memory-limit" : st?.shown ? "gpu" : "2d";
    return {
      state, contexts: Core.activeContextCount(), warmupPending: preparing.size !== 0,
      losses: st?.losses ?? 0, activeBytes: st ? bytesOf(st) : 0, parkedScenes: st?.parked?.size ?? 0
    };
  }
  const finish = I => Core.finish(I, views);
  const composite = I => Core.composite(I, views);
  const loseContext = (I, restoreAfterMs) => Core.loseContext(I, views, restoreAfterMs);
  function evictDocuments(I, docs) {
    if (!docs?.length) return;
    const set = new Set(docs);
    const queued = preparing.get(I);
    if (queued && set.has(queued.doc)) cancelPreparation(I);
    const st = views.get(I);
    if (!st) return;
    for (const d of docs) invalidateDocTextures(st, d);
    for (const [d, S] of [...st.parked]) if (set.has(d)) { freeScene(st.gl, S); st.parked.delete(d); }
    if (st.over && set.has(st.over.doc)) st.over = null;
    if (st.memoryRetry && set.has(st.memoryRetry.doc)) st.memoryRetry = null;
    if (st.scene && set.has(st.scene.doc)) {
      freeScene(st.gl, st.scene);
      st.scene = null;
      hide(I, st);
      if (st.canvas) { WaffleCanvas.resizeBacking(st.canvas, 1, 1); st.backingValid = false; }
    }
    shrinkScratches(st);
  }
  function reset() {
    for (const I of [...preparing.keys()]) cancelPreparation(I);
    for (const I of [...views.keys()]) destroy(I);
  }
  return Object.freeze({
    render, hide, damage, pause, finishMove, refresh, status, stats, diagnosticState, finish, composite,
    loseContext, evictDocuments, reset, release: destroy, kinds: ["schematic"],
    hasView: I => views.has(I), enabled: () => wanted(), failed: () => failed,
    enable(v) { failed = false; failReason = ""; force = v == null ? null : !!v; refresh(); },
    pickTier, overviewScale: Emit.OVERVIEW_HIGH, pinFadeScale: PIN_FADE_HIGH
  });
})();
WaffleCanvas.registerRenderer(WaffleCanvasGPUSchematic);
