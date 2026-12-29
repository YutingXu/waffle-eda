"use strict";
// WaffleMinimap: an overview of the active document with the visible area as a rectangle (View ›
// Minimap; lazy). Click or drag on it to move the view there.
//
// Cheap by construction: the overview is a simplified drawing (board outline, tracks and wires as
// lines, pads, vias and parts as dots in their layer colours). Retain its bitmap and patch only
// confirmed model damage at idle. Camera moves only redraw the rectangle over that bitmap.
globalThis.WaffleMinimap = (() => {
  const W = 220, H = 150, PAD = 6;
  const EMPTY_LAYERS = new Set();
  const host = () => globalThis.WaffleNavHost;
  let box = null, base = null, over = null, tip = null, scratch = null, cache = null, baseJob = null, frame = 0, lastRect = "", dragging = false, appearance = 0, hotCluster = null, clusterRev = 0;

  const token = name => { try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || null; } catch { return null; } };
  // A board's colours come from WafflePCBAppearance, which has its own event, and a sheet's from WaffleSchAppearance.
  // A panel or a drawing has no page of its own here: the canvas's ground and ink.
  const colours = d => d.kind === "schematic" ? globalThis.WaffleSchAppearance : {workspace: token("--canvas-bg") || "#202020", paper: "", wire: getComputedStyle(base).color};
  const groundOf = d => { const c = colours(d); return [c.workspace, c.paper, c.wire].join("|"); };

  const union = (a,b) => !a ? b : !b ? a : [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.max(a[2],b[2]), Math.max(a[3],b[3])];
  const sameBounds = (a,b) => a===b || !!a && !!b && a.every((v,n) => v===b[n]);
  const rawBounds = i => i.points?.length ? Waffle.bounds(i.points) : Number.isFinite(i.x) && Number.isFinite(i.y) ? [i.x,i.y,i.x,i.y] : null;
  const itemsBounds = d => d.items.reduce((b,i) => union(b,rawBounds(i)), null);
  function fixedBounds(d) {
    if (d.kind === "pcb" && d.outline?.length >= 3) return Waffle.bounds(d.outline);
    if (d.kind === "schematic") {
      const S=globalThis.WaffleSchAppearance, h=host(), defs=h?.defs?.();
      if(S?.isInfinite?.(d) && h?.doc?.()===d && h.view?.()?.drawingBounds)return h.view().drawingBounds(d,defs);
      return S?.pageBounds?.(d,defs) || null;
    }
    return null;
  }
  function paddedBounds(b) {
    b = b || [0, 0, 100, 80];
    const w = Math.max(1, b[2] - b[0]), h = Math.max(1, b[3] - b[1]), m = .04 * Math.max(w, h);
    return [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  }
  const bounds = d => paddedBounds(fixedBounds(d) || itemsBounds(d));
  function transform(b) {
    const k = Math.min((W - 2 * PAD) / (b[2] - b[0]), (H - 2 * PAD) / (b[3] - b[1]));
    const ox = (W - (b[2] - b[0]) * k) / 2 - b[0] * k, oy = (H - (b[3] - b[1]) * k) / 2 - b[1] * k;
    return {k, ox, oy, to: p => [ox + p[0] * k, oy + p[1] * k], from: q => [(q[0] - ox) / k, (q[1] - oy) / k]};
  }
  const mapping = d => transform(bounds(d));
  const ratio = () => Math.min(2, globalThis.devicePixelRatio || 1);
  const visible = () => box?.isConnected && !box.hidden && !document.hidden && globalThis.WafflePower?.visible?.() !== false;
  function sameLayers(a,b) {
    if (a.size!==b.size) return false;
    for (const layer of a) if (!b.has(layer)) return false;
    return true;
  }
  const shownItem = (i,pcb,hidden) => !(pcb && i.layer && hidden.has(i.layer));
  const lineItem = i => i.points?.length > 1 && (i.kind === "track" || i.kind === "wire" && !globalThis.Waffle?.isImplicitWire?.(i) || i.kind === "graphic");
  const lineWidth = (i,m) => Math.max(.6, (i.width || .2) * m.k);
  const dotSize = i => i.kind === "part" ? 2.2 : 1.4;
  function background(ctx, d, m, dpr, pcb) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = (pcb ? pcb.system : colours(d)).workspace; ctx.fillRect(0, 0, W, H);
    if (d.kind === "schematic") {
      const S = globalThis.WaffleSchAppearance, page = S.isInfinite(d) ? null : S.pageBounds(d, host()?.defs?.()), a = page && m.to(page), b = page && m.to(page.slice(2));
      ctx.fillStyle = S.paper; if (page) ctx.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); else ctx.fillRect(0, 0, W, H);
    }
    if (pcb && d.outline?.length >= 3) {
      ctx.beginPath(); d.outline.forEach((p, n) => { const q = m.to(p); n ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.closePath();
      ctx.fillStyle = pcb.system.board; ctx.fill(); ctx.strokeStyle = pcb.system.edge; ctx.lineWidth = 1; ctx.stroke();
    }
  }
  function paintItems(ctx, d, items, m, pcb, hidden) {
    const muted = pcb ? null : colours(d).wire;
    const ink = pcb ? l => pcb.color(l || "Top") : () => muted;
    const alpha = pcb ? l => pcb.layerAlpha?.(l) ?? 1 : () => 1;
    ctx.lineCap = "round";
    for (const i of items) {
      if (!shownItem(i,pcb,hidden)) continue;
      if (globalThis.WaffleSchObjects?.isFrame(i)) {
        const q=m.to([i.x,i.y]);ctx.globalAlpha=1;ctx.strokeStyle=muted;ctx.lineWidth=1;
        ctx.strokeRect(q[0],q[1],i.w*m.k,i.h*m.k);
      } else if (lineItem(i)) {
        ctx.globalAlpha = .9 * alpha(i.layer); ctx.strokeStyle = ink(i.layer); ctx.lineWidth = lineWidth(i,m);
        ctx.beginPath(); i.points.forEach((p, n) => { const q = m.to(p); n ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.stroke();
      } else if (Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const q = m.to([i.x, i.y]), s = dotSize(i);
        ctx.globalAlpha = .85 * alpha(i.layer); ctx.fillStyle = ink(i.kind === "via" ? "Multi" : i.layer);
        ctx.fillRect(q[0] - s / 2, q[1] - s / 2, s, s);
      }
    }
    ctx.globalAlpha = 1;
  }
  function entry(i, m, pcb, hidden, fixed, order) {
    const line = lineItem(i), raw = !fixed || line ? rawBounds(i) : null;
    const e = {item:i, order, raw, paint:null, stamp:null};
    if (!shownItem(i,pcb,hidden)) return e;
    let paint, pad;
    if (globalThis.WaffleSchObjects?.isFrame(i)) {
      paint=WaffleSchObjects.frameBounds(i);e.stamp=["frame",...paint];pad=1.5;
    } else if (line && raw) {
      const width = lineWidth(i,m);
      e.stamp = [pcb ? i.layer : null, width];
      for (const [x,y] of i.points) e.stamp.push(x,y);
      paint = raw;
      // The default miter limit allows a corner up to five stroke widths from its vertex.
      pad = 5 * width + 1;
    } else if (Number.isFinite(i.x) && Number.isFinite(i.y)) {
      const size = dotSize(i);
      e.stamp = [pcb ? i.layer : null, !!pcb && i.kind === "via", i.x, i.y, size];
      paint = [i.x,i.y,i.x,i.y];
      pad = size / 2 + 1;
    }
    if (paint) e.paint = [m.ox + paint[0]*m.k-pad,m.oy + paint[1]*m.k-pad,m.ox + paint[2]*m.k+pad,m.oy + paint[3]*m.k+pad];
    return e;
  }
  function computeClusters(d, Hs, rawBounds) {
    const S = globalThis.WaffleSchAppearance, C = globalThis.WaffleSchClusters;
    if (!d || !S?.isInfinite?.(d) || !C?.cluster) return [];
    return C.cluster(d, Hs?.defs?.() || new Map(), {drawingBounds: rawBounds});
  }
  function syncHotCluster(clusters) {
    hotCluster = hotCluster && clusters?.length ? clusters.find(cl => cl.id === hotCluster.id) || null : null;
    syncTip();
  }
  function syncTip() {
    if (!tip) return;
    if (!hotCluster) {
      tip.hidden = true;
      tip.textContent = "";
      if (over) delete over.dataset.hoverCluster;
      return;
    }
    tip.textContent = hotCluster.name + " · " + hotCluster.count + (hotCluster.count === 1 ? " item" : " items");
    tip.hidden = false;
    if (over) over.dataset.hoverCluster = hotCluster.id;
  }
  function fullPaint(d, pcb, hidden, dpr, fixed, outline, journal, Hs) {
    const raw = fixed || itemsBounds(d), m = transform(paddedBounds(raw)), entries = new Map();
    base.width = W*dpr; base.height = H*dpr;
    const ctx = base.getContext("2d");
    background(ctx,d,m,dpr,pcb); paintItems(ctx,d,d.items,m,pcb,hidden);
    if (journal && globalThis.WaffleSpatial) d.items.forEach((i,n) => entries.set(i.id,entry(i,m,pcb,hidden,fixed,n)));
    const canPatch=!!journal && entries.size===d.items.length && !entries.has(undefined) && !!globalThis.WaffleSpatial;
    const clusters = computeClusters(d, Hs, fixed || raw);
    cache = {doc:d, kind:d.kind, pcb, length:d.items.length, appearance, fixed, raw, outline, m, entries, canPatch, index:null, dpr, hidden:new Set(hidden), journal, ground:pcb ? null : groundOf(d), clusters, clusterRev: ++clusterRev};
    syncHotCluster(clusters);
    lastRect = "";
  }
  function mappingChanged(c, old, next) {
    if (sameBounds(old,next)) return false;
    if (!c.raw) return !!next;
    return !!next && (next[0]<c.raw[0] || next[1]<c.raw[1] || next[2]>c.raw[2] || next[3]>c.raw[3]) ||
      !!old && old.some((v,n) => v===c.raw[n] && next?.[n]!==v);
  }
  const sameStamp = (a,b) => a===b || !!a && !!b && a.length===b.length && a.every((v,n) => v===b[n]);
  function patchItems(c, d, pcb, hidden, changes) {
    if (!c.canPatch || !changes?.ids) return false;
    let damage = null, reorder = c.length!==d.items.length, checkMapping = false, count = c.entries.size;
    const updates = new Map();
    for (const id of changes.ids) {
      const old = c.entries.get(id), i = changes.items.get(id), next = i && entry(i,c.m,pcb,hidden,c.fixed,old?.order);
      if (!old && !next) continue;
      count += Number(!!next) - Number(!!old);
      const moved = !old || !next || d.items[old.order]!==i;
      if (moved || !old?.paint && next?.paint) reorder = true;
      const changed = !sameStamp(old?.stamp,next?.stamp);
      if (moved || changed) damage = union(damage,union(old?.paint,next?.paint));
      if (!c.fixed && mappingChanged(c,old?.raw,next?.raw)) checkMapping = true;
      updates.set(id,{old,next,changed});
    }
    if (count!==d.items.length || checkMapping && !sameBounds(itemsBounds(d),c.raw)) return false;
    if (reorder) {
      let last = -1;
      for (const i of d.items) {
        const e = updates.has(i.id) ? updates.get(i.id).next : c.entries.get(i.id);
        if (!e || e.item!==i || !updates.has(i.id) && e.order<=last) return false;
        if (!updates.has(i.id)) last = e.order;
      }
    }
    for (const [id,{old,next,changed}] of updates) {
      if (old && (!next?.paint || old.item!==next.item)) c.index?.remove(old.item);
      if (next) {
        c.entries.set(id,next);
        if (old?.paint && next.paint && old.item===next.item && changed) c.index?.update(next.item);
      } else c.entries.delete(id);
    }
    if (reorder) {
      d.items.forEach((i,n) => { c.entries.get(i.id).order = n; });
      c.index?.reorder(d.items);
    }
    c.length=d.items.length;
    if (!damage) return true;
    return paintDamage(c,d,pcb,hidden,damage);
  }
  function paintDamage(c,d,pcb,hidden,damage) {
    const {dpr,m} = c, [x,y,r,b] = [Math.max(0,Math.floor(damage[0]*dpr)),Math.max(0,Math.floor(damage[1]*dpr)),
      Math.min(base.width,Math.ceil(damage[2]*dpr)),Math.min(base.height,Math.ceil(damage[3]*dpr))];
    if (r<=x || b<=y) return true;
    if ((r-x)*(b-y)>base.width*base.height*.5) return false;
    // Camera-only use never builds the spatial index. The first actual visible edit needs it.
    c.index ||= WaffleSpatial.create(d.items,i => c.entries.get(i.id)?.paint,8);
    const items = c.index.query([x/dpr,y/dpr,r/dpr,b/dpr]);
    scratch ||= WaffleNavCommon.el("canvas");
    if (scratch.width!==base.width) scratch.width=base.width;
    if (scratch.height!==base.height) scratch.height=base.height;
    const ctx = scratch.getContext("2d"), target = base.getContext("2d");
    // Rasterize with the same canvas extent as a full draw. Clipping a crossing stroke at
    // the dirty edge changes antialiasing on some engines, even where the canvas is opaque.
    background(ctx,d,m,dpr,pcb); paintItems(ctx,d,items,m,pcb,hidden);
    target.setTransform(1,0,0,1,0,0); target.clearRect(x,y,r-x,b-y);
    target.drawImage(scratch,x,y,r-x,b-y,x,y,r-x,b-y);
    return true;
  }
  const covered = (old, journal) => !!old && !!journal && old.seq>=journal.floor && old.seq<=journal.seq;
  const sameDisplay = (c, hidden, dpr) => c.appearance===appearance && c.dpr===dpr && sameLayers(c.hidden,hidden);
  function paintBase() {
    const Hs = host(), d = Hs?.doc?.(); if (!visible() || !d) return;
    const dpr = ratio(), pcb = d.kind === "pcb" && globalThis.WafflePCBAppearance, hidden = Hs.hiddenLayers?.() || EMPTY_LAYERS;
    const store = globalThis.WaffleJournal, journal = store?.documentVersions?.(d,Hs.project?.());
    const c = cache, sameDoc = c?.doc===d && c.kind===d.kind && c.pcb===pcb;
    const known = sameDoc && covered(c.journal,journal);
    const sameOuter = known && c.journal.outer===journal.outer;
    const infinite=globalThis.WaffleSchAppearance?.isInfinite?.(d);
    const fixed = sameOuter && !infinite ? c.fixed : fixedBounds(d);
    const outline = sameOuter ? c.outline : pcb && d.outline?.length>=3 ? JSON.stringify(d.outline) : null;
    const sameBase = known && sameDisplay(c,hidden,dpr) && c.outline===outline && sameBounds(c.fixed,fixed);
    const sameItems = sameBase && c.journal.items===journal.items && c.length===d.items.length;
    if (sameItems || sameBase && patchItems(c,d,pcb,hidden,store.recordedChanges(d,c.journal.seq))) {
      c.journal = journal;
      if (infinite && !sameItems) {
        c.clusters = computeClusters(d, Hs, fixed || c.raw);
        c.clusterRev = ++clusterRev;
        syncHotCluster(c.clusters);
      }
    } else {
      fullPaint(d,pcb,hidden,dpr,fixed,outline,journal,Hs);
    }
    requestOverlay();
  }
  function cancelBase() { baseJob?.cancel?.(); baseJob=null; }
  function cancelPaint() {
    cancelBase();
    if (frame) { globalThis.cancelAnimationFrame?.(frame); frame=0; }
  }
  function schedule() {
    if (!visible() || baseJob) return;
    /** @type {{ cancel?: () => void }} */
    const job = {};
    baseJob = job;
    const run = () => { if (baseJob===job) { baseJob=null; paintBase(); } };
    const idle = globalThis.WaffleIdle;
    if (idle) {
      const id=idle.idle(run,{timeout:1500}); job.cancel=() => idle.cancel(id);
    } else if (typeof requestIdleCallback === "function") {
      const id=requestIdleCallback(run,{timeout:1500}); job.cancel=() => globalThis.cancelIdleCallback?.(id);
    } else {
      const id=setTimeout(run,300); job.cancel=() => clearTimeout(id);
    }
  }
  // Certify small edits against the projections already on screen. Larger edits
  // and previews still prepare their base layers at idle.
  function reuseBaseAfterEdit() {
    const Hs=host(),d=Hs?.doc?.(),c=cache;
    if (!d || c?.doc!==d || c.kind!==d.kind || c.length!==d.items.length || dragging || Hs.drag?.() ||
        globalThis.WaffleSchAppearance?.isInfinite?.(d)) return false;
    const pcb=d.kind==="pcb" && globalThis.WafflePCBAppearance, hidden=Hs.hiddenLayers?.() || EMPTY_LAYERS;
    if (c.pcb!==pcb || !sameDisplay(c,hidden,ratio())) return false;
    const store=globalThis.WaffleJournal, journal=store?.documentVersions?.(d,Hs.project?.());
    if (!covered(c.journal,journal) || c.journal.outer!==journal.outer) return false;
    if (c.journal.items!==journal.items) {
      // Bound synchronous work on the edit path, including interleaved records
      // from other documents. Additions, deletions and reorderings go to idle.
      const limit=8;
      if (!c.canPatch || journal.seq-c.journal.seq>limit) return false;
      const changes=store.recordedChanges(d,c.journal.seq,limit);
      if (!changes?.ids?.size || changes.seq!==journal.seq) return false;
      for (const id of changes.ids) {
        const old=c.entries.get(id),i=changes.items.get(id);
        if (!old || !i || old.item!==i || d.items[old.order]!==i || i.points?.length>32) return false;
        const next=entry(i,c.m,pcb,hidden,c.fixed,old.order);
        if (!sameStamp(old.stamp,next.stamp) || !sameBounds(old.raw,next.raw)) return false;
      }
    }
    c.journal=journal;
    return true;
  }
  function changed() {
    if (!visible() || baseJob) return;
    if (reuseBaseAfterEdit()) requestOverlay();
    else schedule();
  }
  function clusterScreenRect(cl, m) {
    const a = m.to([cl.bounds[0], cl.bounds[1]]), b = m.to([cl.bounds[2], cl.bounds[3]]);
    const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
    const pad = 2, minS = 6;
    let rx = x0 - pad, ry = y0 - pad;
    const rw = Math.max(minS, x1 - x0 + 2 * pad), rh = Math.max(minS, y1 - y0 + 2 * pad);
    if (x1 - x0 + 2 * pad < minS) rx = (x0 + x1) / 2 - minS / 2;
    if (y1 - y0 + 2 * pad < minS) ry = (y0 + y1) / 2 - minS / 2;
    const cx0 = Math.max(1, Math.min(W - 3, rx)), cy0 = Math.max(1, Math.min(H - 3, ry));
    const cx1 = Math.max(cx0 + 2, Math.min(W - 1, rx + rw)), cy1 = Math.max(cy0 + 2, Math.min(H - 1, ry + rh));
    return [cx0, cy0, cx1 - cx0, cy1 - cy0];
  }
  function clusterAt(e) {
    if (!over || !cache?.clusters?.length || cache.doc !== host()?.doc?.()) return null;
    const r = over.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const mx = (e.clientX - r.left) * (W / r.width), my = (e.clientY - r.top) * (H / r.height), hitPad = 2;
    if (mx < 0 || mx > W || my < 0 || my > H) return null;
    let best = null, bestArea = Infinity;
    for (const cl of cache.clusters) {
      const [rx, ry, rw, rh] = clusterScreenRect(cl, cache.m);
      if (mx >= rx - hitPad && mx <= rx + rw + hitPad && my >= ry - hitPad && my <= ry + rh + hitPad) {
        const area = rw * rh;
        if (area < bestArea) { best = cl; bestArea = area; }
      }
    }
    return best;
  }
  function pillRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
    else ctx.rect(x, y, w, h);
  }
  function fitPillText(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let end = text.length;
    while (end > 1 && ctx.measureText(text.slice(0, end) + "…").width > maxW) end--;
    return text.slice(0, end) + "…";
  }
  const boxesOverlap = (a, b) => a[0] < b[2] + 2 && a[2] + 2 > b[0] && a[1] < b[3] + 2 && a[3] + 2 > b[1];
  function drawClusterPills(ctx, clusters, m, hot, colors) {
    if (!clusters?.length) return;
    ctx.save();
    ctx.font = "500 10px -apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.direction = "ltr";
    const items = clusters.map(cl => {
      const r = clusterScreenRect(cl, m);
      return {cl, r, area: r[2] * r[3], hot: hot?.id === cl.id};
    }).sort((a, b) => Number(b.hot) - Number(a.hot) || b.area - a.area);
    const placed = [[W - 28, 0, W, 24]];
    if (hot) placed.push([0, H - 20, W, H]);
    for (const {cl, r: [rx, ry, rw, rh], hot: isHot} of items) {
      const rawLabel = isHot ? cl.name + " · " + cl.count : cl.name;
      const text = fitPillText(ctx, rawLabel, isHot ? 124 : 88);
      const pw = Math.min(isHot ? 132 : 96, Math.ceil(ctx.measureText(text).width) + 8), ph = 13;
      const clampX = x => Math.max(2, Math.min(W - pw - 2, x));
      const clampY = y => Math.max(2, Math.min(H - ph - 2, y));
      const candidates = [
        [clampX(rx), clampY(ry - ph - 2)],
        [clampX(rx + 2), clampY(ry + 2)],
        [clampX(rx), clampY(ry + rh + 2)],
        [clampX(rx + 2), clampY(ry + rh - ph - 2)]
      ];
      let chosen = null;
      for (const [px, py] of candidates) {
        const boxRect = [px, py, px + pw, py + ph];
        if (!placed.some(p => boxesOverlap(p, boxRect))) { chosen = boxRect; break; }
      }
      if (!chosen) continue;
      placed.push(chosen);
      const [px, py] = chosen;
      pillRect(ctx, px + .5, py + .5, pw - 1, ph - 1, 3);
      ctx.fillStyle = colors.overlayBg;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = isHot ? colors.accent : colors.lineStrong;
      ctx.stroke();
      ctx.fillStyle = colors.ink;
      ctx.fillText(text, px + 4, py + ph / 2 + .5);
    }
    ctx.restore();
  }
  // The visible area of the active view, drawn over the bitmap.
  function overlay() {
    frame = 0;
    if (!visible()) return;
    const Hs = host(), v = Hs?.view?.(), c = Hs?.canvas?.(), d = Hs?.doc?.();
    if (!over || !v || !c || !cache || cache.doc !== d) return;
    const a = v.screenToWorld([0, 0]), b = v.screenToWorld([c.clientWidth, c.clientHeight]), m = cache.m;
    const p = m.to([Math.min(a[0], b[0]), Math.min(a[1], b[1])]), q = m.to([Math.max(a[0], b[0]), Math.max(a[1], b[1])]);
    const dpr = ratio();
    if (d.kind === "schematic") over.dataset.face = "paper"; else delete over.dataset.face;
    const key = [dpr, appearance, cache.clusterRev || 0, hotCluster?.id || "", ...p.map(x => x.toFixed(1)), ...q.map(x => x.toFixed(1))].join(",");
    if (key === lastRect) return; lastRect = key;
    const ctx = over.getContext("2d");
    if (over.width !== Math.floor(W*dpr) || over.height !== Math.floor(H*dpr)) { over.width = W*dpr; over.height = H*dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const colors = {
      lineStrong: token("--line-strong") || "#5a5a5a",
      overlayBg: token("--overlay") || "#2d2d2d",
      ink: token("--ink") || "#e2e2e2",
      // The accent for the ground this map has: the canvas, or a sheet's paper (camera.css).
      accent: getComputedStyle(over).color
    };
    const clusters = cache.clusters;
    if (clusters?.length) {
      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = colors.lineStrong;
      for (const cl of clusters) {
        if (hotCluster && cl.id === hotCluster.id) continue;
        const [rx, ry, rw, rh] = clusterScreenRect(cl, m);
        ctx.setLineDash(cl.kind === "auto" ? [3, 2] : []);
        ctx.strokeRect(Math.round(rx) + .5, Math.round(ry) + .5, Math.max(2, Math.round(rw) - 1), Math.max(2, Math.round(rh) - 1));
      }
      ctx.restore();
    }
    const x = Math.max(-1, Math.min(W + 1, p[0])), y = Math.max(-1, Math.min(H + 1, p[1])), x2 = Math.max(-1, Math.min(W + 1, q[0])), y2 = Math.max(-1, Math.min(H + 1, q[1]));
    const tint = (...rect) => { ctx.globalAlpha = .15; ctx.fillStyle = colors.accent; ctx.fillRect(...rect); ctx.globalAlpha = 1; };
    tint(x, y, x2 - x, y2 - y);
    ctx.strokeStyle = colors.accent; ctx.lineWidth = 1.5; ctx.strokeRect(x + .5, y + .5, Math.max(2, x2 - x - 1), Math.max(2, y2 - y - 1));
    if (hotCluster && clusters?.includes(hotCluster)) {
      const [rx, ry, rw, rh] = clusterScreenRect(hotCluster, m);
      tint(rx, ry, rw, rh);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(Math.round(rx) + .5, Math.round(ry) + .5, Math.max(2, Math.round(rw) - 1), Math.max(2, Math.round(rh) - 1));
    }
    drawClusterPills(ctx, clusters, m, hotCluster, colors);
  }
  function requestOverlay() { if (!frame && visible()) frame = requestAnimationFrame(overlay); }
  function zoomToCluster(cl) {
    const Hs = host(), v = Hs?.view?.(), c = Hs?.canvas?.();
    if (!v || !c || !cl?.bounds || !cache || cache.doc !== Hs?.doc?.()) return;
    const cam = v.camera();
    const next = globalThis.WaffleNavCommon?.cameraFor
      ? WaffleNavCommon.cameraFor(cl.bounds, c.clientWidth || 800, c.clientHeight || 600, cam, {margin: .18, maxFactor: Infinity})
      : null;
    if (!next) return;
    const target = {...cam, ...next};
    globalThis.WaffleCamera?.settle?.();
    if (globalThis.WaffleCamera?.flyTo) WaffleCamera.flyTo(target);
    else { v.restoreCamera(target); Hs.redraw(); v.moving?.(); }
    requestOverlay();
  }
  // Move the main view so the clicked point is at its centre.
  function jump(e) {
    const Hs = host(), v = Hs?.view?.(); if (!v || !cache || cache.doc!==Hs?.doc?.()) return;
    const r = over.getBoundingClientRect(), w = cache.m.from([e.clientX - r.left, e.clientY - r.top]);
    globalThis.WaffleCamera?.stopFly?.();
    v.restoreCamera({...v.camera(), cx: w[0], cy: w[1]}); Hs.redraw(); v.moving?.(); requestOverlay();
  }
  function updateHover(e) {
    const next = e && e.pointerType !== "touch" ? clusterAt(e) : null;
    if ((next?.id || null) !== (hotCluster?.id || null)) {
      hotCluster = next;
      syncTip();
      requestOverlay();
    }
  }
  function build() {
    box = WaffleNavCommon.el("aside", null, "cam-minimap"); box.setAttribute("aria-label", "Minimap"); box.title = "Minimap: click or drag to move the view";
    base = WaffleNavCommon.el("canvas", null, "cam-minimap-base"); over = WaffleNavCommon.el("canvas", null, "cam-minimap-view");
    for (const c of [base, over]) { c.style.width = W + "px"; c.style.height = H + "px"; }
    tip = WaffleNavCommon.el("span", null, "ui-overlay-label cam-minimap-tip"); tip.hidden = true; tip.setAttribute("role", "status"); tip.setAttribute("aria-live", "polite");
    const close = WaffleNavCommon.el("button", "×", "cam-close ui-close vc-close cam-minimap-close"); close.dataset.fill = "overlay"; close.type = "button"; close.title = "Hide the minimap"; close.setAttribute("aria-label", "Hide the minimap");
    close.onclick = () => show(false);
    box.append(base, over, tip, close);
    over.addEventListener("pointermove", e => {
      if (dragging || e.pointerType === "touch") return;
      updateHover(e);
    });
    over.addEventListener("pointerleave", () => updateHover(null));
    over.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      e.preventDefault(); dragging = true;
      const target = clusterAt(e);
      if (target) {
        const sx = e.clientX, sy = e.clientY;
        let moved = false;
        globalThis.WafflePointerDrag.follow(over, e, {
          move: ev => {
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 4) moved = true;
            if (moved) jump(ev);
          },
          end: ev => {
            dragging = false;
            if (ev?.type === "pointerup") {
              if (!moved) zoomToCluster(target);
              else globalThis.WaffleCamera?.settle?.();
              updateHover(ev);
            } else updateHover(null);
          }
        });
        return;
      }
      globalThis.WafflePointerDrag.follow(over, e, {move: jump, end: ev => {
        dragging = false;
        if (ev?.type === "pointerup") { globalThis.WaffleCamera?.settle?.(); updateHover(ev); }
        else updateHover(null);
      }});
      jump(e);
    });
    over.addEventListener("wheel", e => { e.preventDefault(); const Hs = host(), v = Hs?.view?.(); if (!v) return; v.zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * .008)); Hs.redraw(); v.moving?.(); }, {passive: false});
  }
  function place() {
    const stage = host()?.canvas?.()?.parentElement;
    if (stage && box.parentElement !== stage) stage.append(box);
  }
  function show(on = !box || box.hidden) {
    if (on && !box) build();
    if (!box) return;
    box.hidden = !on;
    if (on) { place(); schedule(); requestOverlay(); }
    else { cancelPaint(); cache=null; dragging=false; hotCluster=null; syncTip(); }
    globalThis.WaffleNavCommon?.setChecked?.("minimap", !!on);
    // Only a change is stored: following the preference after Restore defaults must not store it again.
    const camera = globalThis.WaffleCamera;
    if (camera.cfg["camera.minimap"] !== !!on) camera.setPref("camera.minimap", !!on);
  }
  function attach(Hs) {
    Hs.registerAction("minimap", () => show(!box || box.hidden));
    Hs.addRenderer((d, info) => {
      if (info?.active && visible()) {
        if (cache?.doc!==d || cache.dpr!==ratio() || d.kind==="pcb" && !sameLayers(cache.hidden,Hs.hiddenLayers?.() || EMPTY_LAYERS)) schedule();
        requestOverlay();
      }
      return null;
    });
    Hs.on("change", changed);
    Hs.on("document", () => { if (box && !box.hidden) { hotCluster = null; syncTip(); place(); schedule(); requestOverlay(); } });
    const appearanceChanged = () => { appearance++; schedule(); requestOverlay(); };
    globalThis.addEventListener?.("atrium-pcb-appearance", appearanceChanged);
    // Any theme setting (motion, density, font size) fires this. Only colours the bitmap read rebuild
    // it; the rectangle is redrawn (its accent) without touching the geometry.
    globalThis.addEventListener?.("atrium-theme", () => {
      if (!cache || !cache.pcb && cache.ground !== groundOf(cache.doc)) { appearanceChanged(); return; }
      lastRect = ""; requestOverlay();
    });
    const powerChanged = () => { if (visible()) { place(); schedule(); requestOverlay(); } else cancelPaint(); };
    globalThis.WafflePower?.onChange?.(powerChanged);
    document.addEventListener("visibilitychange", powerChanged);
  }
  if (globalThis.WaffleNavCommon?.ready && globalThis.document) globalThis.WaffleNavCommon.ready(attach);
  return {show, isOpen: () => !!box && !box.hidden, bounds, mapping, clusters: () => cache?.clusters || [], repaint() { cancelBase(); paintBase(); }};
})();
