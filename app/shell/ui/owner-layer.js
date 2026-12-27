"use strict";

// Owner layers: where a decoration that belongs to one element is drawn (a scroll thumb, a completion
// ghost over a field, a hint, readout or flash over a canvas). The page is a stack of layers: the
// workbench is one (isolated), and above it in fixed order come the app bar, floating panels and context
// menus (--z-float), toasts, popovers, alerts, then the top layer (modal dialogs and open popovers). A
// decoration joins its owner's own layer, never the body at a high z-index, so whatever is drawn over
// its owner (a menu, a floating panel, a dialog) also covers the decoration, and its z-index only orders
// it among its owner's neighbours. docs/design-system.md › Layers.
globalThis.WaffleLayer = (() => {
  const G = globalThis, doc = G.document;
  if (!doc) return Object.freeze({});
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const TOP = "dialog[open], :popover-open, .appbar";
  const css = n => (winOf(n)?.getComputedStyle || getComputedStyle)(n);
  // Does n start a stacking context of its own (the properties that do, as far as the app uses them)?
  function stacks(n) {
    const cs = css(n);
    if (cs.position === "fixed" || cs.position === "sticky") return true;
    if (cs.zIndex !== "auto") {
      if (cs.position !== "static") return true;
      const p = n.parentElement && css(n.parentElement).display;
      if (/flex|grid/.test(p || "")) return true;
    }
    return cs.isolation === "isolate" || +cs.opacity < 1 || cs.transform !== "none" || cs.translate !== "none" ||
      cs.scale !== "none" || cs.rotate !== "none" || cs.filter !== "none" || (cs.backdropFilter || "none") !== "none" ||
      cs.mixBlendMode !== "normal" || /paint|layout|strict|content/.test(cs.contain || "") ||
      /transform|opacity|filter|translate|scale|rotate/.test(cs.willChange || "");
  }
  // The layer a decoration of `owner` belongs to: the nearest ancestor that stacks, inside the owner's
  // dialog, popover or app bar (or the body). With own, an owner that is itself that dialog or popover
  // hosts its decorations (a scrolling popover's thumb stays in the top layer with it).
  function layer(owner, {own = false} = {}) {
    const d = docOf(owner) || doc;
    const top = owner.closest?.(TOP) || d.body;
    if (top === owner) return own ? owner : owner.parentElement?.closest?.(TOP) || d.body;
    for (let n = owner.parentElement; n && n !== top; n = n.parentElement) if (stacks(n)) return n;
    return top;
  }
  // A layer can outlive the owner of a decoration in it, or stay shown when the owner is hidden: a
  // context menu in a body portal closes, an app bar menu (a <details>) closes, a row is replaced, a
  // dialog closes with its thumb and its drag. Nothing then tells the decoration, and a later pointer or
  // scroll event is no notice: Escape closes a menu without one. watch(node, owner, leave) calls leave()
  // as soon as the owner has left the document or stopped being shown (display: none on it or an
  // ancestor, a closed <details>, dialog or popover), whether or not the node went with it, and forgets
  // the pair once the node has left on its own. Nothing polls: a MutationObserver hears removals, a
  // ResizeObserver an owner's box going away (hidden, display: none), and the document the toggle and
  // close events of <details>, popovers and dialogs (a closed <details> keeps its content's boxes, only
  // skipped, so no size changes). All of them run only while there are pairs.
  // attach(node, owner, {leave}) watches as well.
  const docs = new WeakMap(), nodeDocs = new WeakMap(), CLOSES = ["toggle", "close"];
  const gone = (owner, d) => !owner.isConnected || (d && owner.ownerDocument !== d) || (owner.checkVisibility ? !owner.checkVisibility() : !owner.getClientRects().length);
  function docState(d) {
    let st = docs.get(d);
    if (!st) {
      st = {watched: new Map(), owners: new Map(), removals: null, boxes: null, closed: () => sweep(d)};
      docs.set(d, st);
    }
    return st;
  }
  function forget(st, node, w) {
    st.watched.delete(node);
    nodeDocs.delete(node);
    const n = st.owners.get(w.owner) - 1;
    if (n > 0) st.owners.set(w.owner, n); else {st.owners.delete(w.owner); st.boxes?.unobserve(w.owner);}
  }
  function sweep(d) {
    const st = docs.get(d);
    if (!st) return;
    for (const [node, w] of st.watched) {
      if (gone(w.owner, d)) {forget(st, node, w); try {w.leave();} catch (e) {G.console?.error?.(e);}}
      else if (!node.isConnected) forget(st, node, w);
    }
    if (!st.watched.size && st.removals) {
      st.removals.disconnect(); st.boxes?.disconnect(); st.removals = st.boxes = null;
      for (const type of CLOSES) d.removeEventListener(type, st.closed, true);
    }
  }
  function watch(node, owner, leave) {
    const d = docOf(owner) || doc, w = winOf(d);
    const MO = w.MutationObserver || G.MutationObserver;
    if (typeof MO !== "function") return;
    const prevDoc = nodeDocs.get(node);
    if (prevDoc) {
      const pst = docs.get(prevDoc), was = pst?.watched.get(node);
      if (was) forget(pst, node, was);
    }
    const st = docState(d);
    st.watched.set(node, {owner, leave});
    nodeDocs.set(node, d);
    st.owners.set(owner, (st.owners.get(owner) || 0) + 1);
    if (!st.removals && d.documentElement) {
      st.removals = new MO(records => {if (records.some(r => r.removedNodes.length)) sweep(d);});
      st.removals.observe(d.documentElement, {childList:true, subtree:true});
      for (const type of CLOSES) d.addEventListener(type, st.closed, true);
    }
    const RO = w.ResizeObserver || G.ResizeObserver;
    if (typeof RO === "function") {
      // The first report for each owner is its current box; only a box that went away leaves.
      st.boxes ??= new RO(entries => {if (entries.some(e => gone(e.target, d))) sweep(d);});
      st.boxes.observe(owner);
    }
  }
  // A menu, popover or picker that its feature puts in the window (under a button, at the pointer). put() runs now, and
  // again whenever the window itself changes size while node is shown: a window made smaller never leaves it outside,
  // and one made larger gives it its own place back. put() finds the node without the place it had: beside the old one
  // there may be less room than its content wants, and it would be measured too narrow.
  const puts = new WeakMap();
  function placed(node, put) {
    puts.set(node, put);
    node.dataset.placed = "";
    place(node);
  }
  function place(node) {
    node.style.left = node.style.top = node.style.maxHeight = "";
    puts.get(node)?.();
  }
  // After everything else that hears the resize: what a popover hangs from may move with it (a floating panel, a marker
  // on a canvas, a button of a header that folds). Observers report in the order they were made, so a new one is last.
  // (The dock sends a resize event of its own after a sash step; the window is then as large as before.)
  function sized(e) {
    if (!e.isTrusted) return;
    const d = this.document;
    this.requestAnimationFrame(() => {
      const last = new this.ResizeObserver(() => {
        last.disconnect();
        for (const node of d.querySelectorAll("[data-placed]")) if (node.checkVisibility() && !node.inert) place(node);
      });
      last.observe(d.documentElement);
    });
  }
  onDoc(({type, doc: d, win}) => {
    if (type === "attach") win?.addEventListener?.("resize", sized);
    if (type !== "detach" || !d) return;
    const st = docs.get(d);
    if (!st) return;
    for (const [node, w] of [...st.watched]) {
      forget(st, node, w);
      try {w.leave();} catch (e) {G.console?.error?.(e);}
    }
    st.removals?.disconnect(); st.boxes?.disconnect();
    for (const ev of CLOSES) d.removeEventListener(ev, st.closed, true);
    docs.delete(d);
  });
  function attach(node, owner, options) {
    const host = layer(owner, options);
    if (node.parentElement !== host) host.append(node);
    if (options?.leave) watch(node, owner, options.leave);
    return host;
  }
  // A fixed-position node is placed in viewport coordinates unless an ancestor (a transform, a filter,
  // containment) becomes its containing block; then its coordinates start at that block's padding box.
  function containing(n) {
    const d = docOf(n) || doc;
    for (; n && n.nodeType === 1 && n !== d.documentElement; n = n.parentElement) {
      const cs = css(n);
      if (cs.transform !== "none" || cs.translate !== "none" || cs.scale !== "none" || cs.rotate !== "none" ||
        cs.perspective !== "none" || cs.filter !== "none" || (cs.backdropFilter || "none") !== "none" ||
        /paint|layout|strict|content/.test(cs.contain || "") || /transform|filter|perspective/.test(cs.willChange || "")) return n;
    }
    return null;
  }
  // How a node in host is positioned. A positioned host that does not scroll (a floating panel, a card,
  // a dialog) holds it absolutely, so it moves with the host; otherwise it is fixed, in viewport coordinates unless an
  // ancestor (a transform, a filter, containment) becomes its containing block. x, y is the viewport
  // point that left:0; top:0 lands on.
  function origin(host) {
    const d = docOf(host) || doc;
    const hs = host && host !== d.body ? css(host) : null;
    if (hs && hs.position !== "static" && !/auto|scroll/.test(hs.overflowX + hs.overflowY)) {
      const r = host.getBoundingClientRect();
      return {position:"absolute", x:r.left + host.clientLeft - host.scrollLeft, y:r.top + host.clientTop - host.scrollTop};
    }
    const cb = host && containing(host);
    if (!cb) return {position:"fixed", x:0, y:0};
    const r = cb.getBoundingClientRect();
    return {position:"fixed", x:r.left + cb.clientLeft - cb.scrollLeft, y:r.top + cb.clientTop - cb.scrollTop};
  }
  // Put a node (already attached) at viewport point x, y.
  function at(node, x, y) {
    const d = docOf(node) || doc;
    const o = origin(node.parentElement || d.body);
    node.style.position = o.position;
    node.style.left = x - o.x + "px"; node.style.top = y - o.y + "px";
  }
  // The part of owner that can be seen: its box cut by every ancestor that clips (scrollers, panes) and
  // the viewport. Null when none of it is shown (hidden, detached or scrolled away).
  function visible(owner) {
    if (!owner?.isConnected || !owner.getClientRects().length) return null;
    const d = docOf(owner) || doc, w = winOf(d);
    const b = owner.getBoundingClientRect();
    let l = b.left, t = b.top, r = b.right, btm = b.bottom;
    for (let n = owner.parentElement; n && n !== d.documentElement; n = n.parentElement) {
      const cs = css(n);
      if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const c = n.getBoundingClientRect();
      if (cs.overflowX !== "visible") {l = Math.max(l, c.left + n.clientLeft); r = Math.min(r, c.left + n.clientLeft + n.clientWidth);}
      if (cs.overflowY !== "visible") {t = Math.max(t, c.top + n.clientTop); btm = Math.min(btm, c.top + n.clientTop + n.clientHeight);}
      if (cs.position === "fixed") break;
    }
    l = Math.max(l, 0); t = Math.max(t, 0); r = Math.min(r, w.innerWidth); btm = Math.min(btm, w.innerHeight);
    return r > l && btm > t ? {left:l, top:t, right:r, bottom:btm, width:r - l, height:btm - t} : null;
  }
  // Clip a placed node to its owner's visible part (clip-path in the node's own box); false when the
  // owner cannot be seen, and the node is then hidden.
  function clip(node, owner) {
    const v = visible(owner);
    node.style.visibility = v ? "" : "hidden";
    if (!v) {node.style.clipPath = ""; return false;}
    const b = node.getBoundingClientRect();
    const i = [v.top - b.top, b.right - v.right, b.bottom - v.bottom, v.left - b.left].map(n => Math.max(0, n));
    node.style.clipPath = i.some(n => n > 0) ? `inset(${i.map(n => n + "px").join(" ")})` : "";
    return true;
  }
  return Object.freeze({stacks, layer, attach, watch, placed, origin, at, visible, clip});
})();
