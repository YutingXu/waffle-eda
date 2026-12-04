"use strict";

// Overlay scrollbars, as on the Mac with "Show scroll bars: When scrolling". No native scrollbar takes
// layout space (shell/ui/components.css hides them), so content never changes width when it starts to scroll.
// This module draws one thin thumb over the edge of whatever scrolls: while it scrolls, and while a mouse
// or pen nears that edge, when the thumb widens and can be dragged. It fades out after a pause.
// Loaded at idle and on the first scroll (lazy.js); nothing here runs until something scrolls.
globalThis.WaffleOverlayScroll = (() => {
  const G = globalThis, doc = G.document;
  if (!doc) return Object.freeze({});
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const HIDE_MS = 900, EDGE = 14, MIN = 24, INSET = 2;
  // Strips that scroll sideways without a bar: tab strips, the toolbars and the Messages header.
  const SKIP = ".ui-tabs,#document-tabs,.pane-tabs,.active-bar,.layer-tabs,.msg-head,.dock-tabs,.ui-select-list";
  // scroller -> {v, h, timer, hot, ref}. A scroller is held only weakly: a closed dialog or panel must not
  // stay in memory, with its whole subtree, because the pointer once crossed it. tracked lists the
  // scrollers for the sweeps below. A scroller that leaves the document (a menu closed with Escape, a
  // dialog closed mid-drag) takes its thumbs and its drag with it at once: the owner layer watches each
  // thumb's scroller (shell/ui/owner-layer.js), since its next pointer move may never come.
  const bars = new WeakMap(), tracked = new Set();
  const weak = el => typeof WeakRef === "function" ? new WeakRef(el) : {deref:() => el};
  function scrollers() {
    const live = [];
    for (const ref of tracked) {
      const el = ref.deref();
      if (!el) tracked.delete(ref);
      else if (!el.isConnected) drop(el);
      else live.push([el, bars.get(el)]);
    }
    return live;
  }
  let drag = null;
  const frames = new Map(), pendingByWin = new Map();
  const measure = new Set(), quiet = new Set();

  const rootScroller = (d = doc) => d.scrollingElement || d.documentElement;
  function overflows(el, axis) {
    if (axis === "v" ? el.scrollHeight - el.clientHeight < 1 : el.scrollWidth - el.clientWidth < 1) return false;
    const d = docOf(el) || doc, w = winOf(d);
    if (el === rootScroller(d)) return true;
    const o = (w.getComputedStyle || getComputedStyle)(el)[axis === "v" ? "overflowY" : "overflowX"];
    return o === "auto" || o === "scroll";
  }
  // The thumb joins its scroller's own layer (shell/ui/owner-layer.js): the nearest ancestor that stacks, in
  // the scroller's dialog, popover or app bar, else the body; a scrolling dialog or popover hosts its own
  // thumb. Whatever draws over the scroller (a menu, a floating panel) then also covers the thumb.
  const L = () => G.WaffleLayer;
  // In that layer the thumb only has to clear what its scroller draws at that edge: its sticky headers
  // and pinned columns. It takes one more than the highest of their z-indexes, so everything else in the
  // layer at a higher z-index still covers it. A scroller that is itself a layer shares its z-index, and
  // the thumb, appended after it, paints over it. Sticky rows sit near the top: the scan is capped, and
  // runs on each full placement (shown, hovered, resized), never per scroll.
  const SCAN = 600;
  function stickyTop(el) {
    const d = docOf(el) || doc, w = winOf(d), css = w.getComputedStyle || getComputedStyle;
    let z = 0, n = 0;
    const walk = d.createTreeWalker(el, 1);
    for (let e = walk.nextNode(); e && n < SCAN; e = walk.nextNode(), n++) {
      const cs = css(e);
      if (cs.position === "sticky") z = Math.max(z, parseInt(cs.zIndex, 10) || 0);
    }
    return z;
  }
  function layerOf(el, host) {
    const d = docOf(el) || doc, w = winOf(d), css = w.getComputedStyle || getComputedStyle;
    if (el !== host && el !== rootScroller(d) && L().stacks(el)) return String(parseInt(css(el).zIndex, 10) || 0);
    return String(stickyTop(el) + 1);
  }
  const stale = b => [b.v, b.h].some(t => t && !t.isConnected);
  function thumb(el, axis) {
    const d = docOf(el) || doc;
    const t = d.createElement("div");
    t.className = "ui-scroll-thumb";
    t.dataset.axis = axis;
    t.setAttribute("aria-hidden", "true");
    t.addEventListener("pointerdown", e => startDrag(e, el, axis, t));
    return t;
  }
  function entry(el) {
    let b = bars.get(el);
    if (!b) {b = {v:null, h:null, timer:0, hot:false, ref:weak(el)}; bars.set(el, b); tracked.add(b.ref);}
    return b;
  }
  // A full placement measures the scroller once (rects, sizes) and parks each thumb at the start of its
  // track. A scroll then only moves the thumb with a transform from scrollTop/scrollLeft, which reads no
  // rects and writes nothing that needs layout, so scrolling a long list stays layout-free.
  function place(el, b, show = true) {
    if (!el.isConnected) {drop(el); return;}
    const d = docOf(el) || doc, w = winOf(d);
    const host = L().layer(el, {own:true}), r = el === rootScroller(d) ? {left:0, top:0, right:w.innerWidth, bottom:w.innerHeight, width:w.innerWidth, height:w.innerHeight} : el.getBoundingClientRect();
    const o = L().origin(host), ox = -o.x, oy = -o.y;
    // A follow placement (the layer moved under a fixed thumb) reuses the z-index found last time.
    let z = show || b.z == null ? null : b.z;
    b.geo = {};
    for (const axis of ["v", "h"]) {
      if (axis === "h" && el.matches?.(SKIP)) continue;
      const shown = overflows(el, axis);
      let t = b[axis];
      if (!shown) {t?.remove(); b[axis] = null; continue;}
      if (!t || t.parentElement !== host) {t?.remove(); t = b[axis] = thumb(el, axis); host.append(t); L().watch(t, el, () => drop(el));}
      t.style.position = o.position;
      t.style.zIndex = b.z = z ??= layerOf(el, host);
      if (axis === "v") {
        const track = r.height - 2 * INSET, size = Math.max(MIN, track * el.clientHeight / el.scrollHeight);
        b.geo.v = {free:track - size, range:Math.max(1, el.scrollHeight - el.clientHeight)};
        t.style.left = Math.round(r.right + ox - INSET) + "px"; t.style.top = Math.round(r.top + oy + INSET) + "px";
        t.style.height = Math.round(size) + "px"; t.style.width = "";
      } else {
        const track = r.width - 2 * INSET, size = Math.max(MIN, track * el.clientWidth / el.scrollWidth);
        b.geo.h = {free:track - size, range:Math.max(1, el.scrollWidth - el.clientWidth)};
        t.style.top = Math.round(r.bottom + oy - INSET) + "px"; t.style.left = Math.round(r.left + ox + INSET) + "px";
        t.style.width = Math.round(size) + "px"; t.style.height = "";
      }
      t.toggleAttribute("data-hot", b.hot || drag?.thumb === t);
    }
    move(el, b, show);
  }
  function move(el, b, show = true) {
    for (const axis of ["v", "h"]) {
      const t = b[axis], g = b.geo?.[axis];
      if (!t || !g) continue;
      const at = Math.round(g.free * (axis === "v" ? el.scrollTop : el.scrollLeft) / g.range);
      t.style.transform = axis === "v" ? `translateY(${at}px)` : `translateX(${at}px)`;
      if (show) t.toggleAttribute("data-shown", true);
    }
    if (!show) return;
    clearTimeout(b.timer);
    if (!b.hot && !drag) b.timer = setTimeout(() => fade(el), HIDE_MS);
  }
  function fade(el) {
    const b = bars.get(el); if (!b) return;
    if (!el.isConnected) {drop(el); return;}
    if (b.hot || drag) return;
    for (const axis of ["v", "h"]) b[axis]?.removeAttribute("data-shown");
  }
  function drop(el) {
    if (drag?.el === el) drag.end();
    const b = bars.get(el); if (!b) return;
    clearTimeout(b.timer); b.v?.remove(); b.h?.remove(); bars.delete(el); tracked.delete(b.ref);
    measure.delete(el); quiet.delete(el);
    const w = winOf(el);
    pendingByWin.get(w)?.delete(el);
  }
  // full: measure again (shown, resized, hot or dragged); otherwise only the scroll position moved.
  // follow: re-place without showing (its layer moved under it, the scroller itself did not scroll).
  function schedule(el, full = true, follow = false) {
    if (!el || !el.isConnected) return;
    const d = docOf(el);
    if (!d || !cleanups.has(d) || (G.WaffleHostDocuments?.has && !G.WaffleHostDocuments.has(d))) return;
    const w = winOf(el);
    let pending = pendingByWin.get(w);
    if (!pending) { pending = new Set(); pendingByWin.set(w, pending); }
    if (follow) {if (!pending.has(el)) quiet.add(el);} else quiet.delete(el);
    pending.add(el);
    const b = bars.get(el);
    if (full || !b?.geo || stale(b)) measure.add(el);
    if (frames.has(w)) return;
    const raf = w.requestAnimationFrame || requestAnimationFrame;
    frames.set(w, raf(() => {
      frames.delete(w);
      const batch = [...pending];
      pending.clear();
      for (const p of batch) {
        const wasMeasure = measure.delete(p), wasQuiet = quiet.delete(p);
        const cur = entry(p);
        if (wasMeasure) place(p, cur, !wasQuiet);
        else if (p.isConnected) move(p, cur);
        else drop(p);
      }
    }));
  }
  function scrolled(e, d) {
    const el = e.target === d ? rootScroller(d) : e.target;
    if (el?.nodeType !== 1 || el.matches?.(SKIP) && !overflows(el, "v")) return;
    schedule(el, false);
    // Scrollers inside it moved: a shown thumb follows with a full placement (without showing it again);
    // a hidden one forgets its geometry, so it is measured afresh when it next shows.
    for (const [inner, b] of scrollers()) {
      if (inner === el || !el.contains(inner)) continue;
      if ([b.v, b.h].some(t => t?.hasAttribute("data-shown"))) schedule(inner, true, true); else b.geo = null;
    }
  }
  // A mouse or pen near a scroller's edge shows its thumb, wide enough to grab.
  function scrollerAt(node) {
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) if (overflows(n, "v") && !n.classList.contains("ui-scroll-thumb")) return n;
    return null;
  }
  function moved(e, d) {
    if (e.pointerType === "touch" || drag) return;
    if (e.target.classList?.contains("ui-scroll-thumb")) return;
    const el = scrollerAt(e.target);
    for (const [s, b] of scrollers()) if (b.hot && s !== el && docOf(s) === d) {b.hot = false; place(s, b);}
    if (!el) return;
    const r = el.getBoundingClientRect(), near = r.right - e.clientX <= EDGE && e.clientX <= r.right;
    // Only a scroller whose edge the pointer reaches gets an entry; passing over one leaves no trace.
    if (near !== !!bars.get(el)?.hot) {entry(el).hot = near; schedule(el);}
  }
  function startDrag(e, el, axis, t) {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const r = el.getBoundingClientRect(), v = axis === "v";
    const track = (v ? r.height : r.width) - 2 * INSET, size = v ? t.offsetHeight : t.offsetWidth;
    const range = v ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    drag?.end();
    const from = v ? e.clientY : e.clientX, start = v ? el.scrollTop : el.scrollLeft, ratio = range / Math.max(1, track - size);
    // The drag ends however its capture ends (shell/ui/pointer-drag.js), and drop() ends it at once when its
    // scroller leaves or hides: a thumb removed mid-drag (Escape closed its dialog) hears no release.
    const state = drag = {el, thumb:t, end:null};
    state.end = G.WafflePointerDrag.follow(t, e, {
      move: ev => { el[v ? "scrollTop" : "scrollLeft"] = start + ((v ? ev.clientY : ev.clientX) - from) * ratio; },
      end: () => {
        if (drag !== state) return;
        drag = null;
        if (el.isConnected) schedule(el);
      }});
    schedule(el);
  }
  const cleanups = new WeakMap();
  onDoc(({type, doc: d, win: w}) => {
    if (!d) return;
    const win = w || d.defaultView || G;
    if (type === "attach") {
      if (cleanups.has(d)) return;
      const onScroll = e => scrolled(e, d);
      const onMove = e => moved(e, d);
      const onResize = () => { for (const [el] of scrollers()) if (docOf(el) === d) schedule(el); };
      d.addEventListener("scroll", onScroll, {capture:true, passive:true});
      d.addEventListener("pointermove", onMove, {capture:true, passive:true});
      win?.addEventListener?.("resize", onResize);
      cleanups.set(d, () => {
        d.removeEventListener("scroll", onScroll, {capture:true});
        d.removeEventListener("pointermove", onMove, {capture:true});
        win?.removeEventListener?.("resize", onResize);
        for (const [el] of scrollers()) if (docOf(el) === d) drop(el);
        const raf = frames.get(win);
        if (raf != null) { (win.cancelAnimationFrame || cancelAnimationFrame)(raf); frames.delete(win); }
        pendingByWin.delete(win);
      });
    } else if (type === "detach") {
      const off = cleanups.get(d);
      cleanups.delete(d);
      off?.();
    }
  });
  return Object.freeze({show:el => schedule(el), thumbs:() => scrollers().flatMap(([, b]) => [b.v, b.h].filter(Boolean))});
})();
