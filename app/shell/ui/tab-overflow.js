"use strict";
// Editor tab strips that hold more tabs than fit (lazy; editor-demand.js loads it with the document tab
// commands, split-tabs.js hands it each pane strip). One policy for the document strip and every split
// pane's strip (docs/ui-library.md › Tabs):
//   - the strip scrolls sideways (a trackpad, or a mouse wheel turned over it) and never shows a scrollbar;
//   - each side that has tabs beyond it fades out (data-overflow="start", "end" or "start end" on the strip);
//   - a ⋯ button after the tabs, shown only while the strip overflows, lists every tab in strip order
//     (the shown one ticked) and shows the one chosen, through the shared dropdown menu;
//   - the selected tab scrolls fully into view, clear of the fades, whenever the selection moves to it.
// The ⋯ goes after the strip (the document strip, which is itself the tablist) or first into the strip's
// .ui-tab-strip-end, the group of trailing controls that stays in view while a pane strip scrolls.
// Measured on resize, scroll and tab changes, at most once per frame; nothing runs while nothing changes.
// A sideways scroller that is not a tab strip (a table header toolbar, .ui-toolbar[data-table]) takes only the
// fades: edges() marks its data-overflow the same way, with no ⋯ and no tab to reveal.
//
//   WaffleTabOverflow.watch(strip)  start watching a strip (idempotent)
//   WaffleTabOverflow.edges(node)   mark the cut sides of any other sideways scroller (idempotent)
//   WaffleTabOverflow.refresh(strip) / reveal(strip, tab)
globalThis.WaffleTabOverflow = (() => {
  const doc = globalThis.document;
  if (!doc) return Object.freeze({});
  const STRIPS = ".ui-editor-tab-strip:is([data-tab-strip=documents],[data-tab-strip=pane])";
  const TABS = ':scope > [role=tab]:not([hidden]), :scope > .document-tab:not([hidden])';
  const state = new WeakMap(); // strip -> {wrap, button, selected}
  const pending = new Set();
  let frame = 0;

  const owner = n => {for (let x = n; x; x = x.parentElement) if (state.has(x)) return x; return null;};
  const tabsOf = strip => [...strip.querySelectorAll(TABS)];
  const selectedOf = strip => tabsOf(strip).find(t => t.getAttribute("aria-selected") === "true") || null;
  const fade = strip => parseFloat(getComputedStyle(strip).getPropertyValue("--ui-tab-fade")) || 0;
  const endGroup = strip => strip.querySelector(":scope > .ui-tab-strip-end");

  function moreButton() {
    const wrap = doc.createElement("span"), b = doc.createElement("button");
    wrap.className = "ui-tab-overflow"; wrap.hidden = true;
    b.type = "button"; b.className = "ui-icon-button";
    b.setAttribute("aria-label", "Open documents"); b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.dataset.tooltipLabel = "Open documents";
    // The icon bank's ⋯ every overflow menu uses (Projects, Messages, dock tab strips).
    const NS = "http://www.w3.org/2000/svg", icon = doc.createElementNS(NS, "svg"), use = doc.createElementNS(NS, "use");
    icon.setAttribute("class", "icon"); icon.setAttribute("aria-hidden", "true"); use.setAttribute("href", "#i-more");
    icon.append(use); b.append(icon); wrap.append(b);
    return {wrap, button: b};
  }
  // ⋯ sits first in the strip's trailing group, or right after a strip without one.
  function place(strip, s) {
    const end = endGroup(strip);
    if (end) {if (end.firstElementChild !== s.wrap) end.prepend(s.wrap);}
    else if (strip.nextElementSibling !== s.wrap && strip.parentElement) strip.after(s.wrap);
  }
  function label(tab) {
    const text = tab.querySelector(":scope > span:not([aria-hidden])")?.textContent || tab.textContent || "";
    return text.trim() || tab.title || "Untitled";
  }
  function menu(strip, s) {
    const entries = tabsOf(strip).map(tab => ({label: label(tab), checked: tab.getAttribute("aria-selected") === "true", radio: true, enabled: true,
      run: () => {if (tab.isConnected) {tab.click(); reveal(strip, tab);}}}));
    const L = globalThis.WaffleLazy;
    const open = M => {if (s.button.isConnected) M.dropdown(s.button, entries);};
    if (globalThis.WaffleContextMenu) open(globalThis.WaffleContextMenu);
    else L?.need?.("WaffleContextMenu").then(open, e => globalThis.WaffleNavHost?.info?.(e.message));
  }

  // Scroll so the tab shows whole, clear of the fades and the trailing group. Whole pixels only.
  function reveal(strip, tab) {
    if (!tab || tab.parentElement !== strip || strip.scrollWidth - strip.clientWidth < 1) return;
    const box = strip.getBoundingClientRect(), t = tab.getBoundingClientRect(), f = fade(strip);
    const end = endGroup(strip), endW = end ? end.getBoundingClientRect().width : 0;
    const lo = box.left + strip.clientLeft + f, hi = box.left + strip.clientLeft + strip.clientWidth - endW - f;
    let dx = 0;
    if (t.left < lo) dx = t.left - lo;
    else if (t.right > hi) dx = Math.min(t.right - hi, t.left - lo);
    if (dx) strip.scrollLeft = Math.round(strip.scrollLeft + dx);
  }
  // The sides with content beyond them: "start", "end", "start end" or none.
  function markSides(node) {
    const max = node.scrollWidth - node.clientWidth, x = Math.abs(node.scrollLeft);
    const sides = max >= 1 ? [x >= 1 && "start", x <= max - 1 && "end"].filter(Boolean).join(" ") : "";
    if ((node.dataset.overflow || "") !== sides) {if (sides) node.dataset.overflow = sides; else delete node.dataset.overflow;}
    return sides;
  }
  function measure(strip) {
    const s = state.get(strip);
    if (!s) return;
    if (s.edges) {if (strip.isConnected) markSides(strip); return;}
    if (!strip.isConnected) { // a pane strip whose split closed: let it go
      state.delete(strip); s.wrap.remove();
      if (resized) for (const n of [strip, ...strip.children]) resized.unobserve(n);
      return;
    }
    place(strip, s);
    // ⋯ first: showing it narrows the document strip. It hides only once the tabs fit without it.
    if (s.wrap.hidden) {if (strip.scrollWidth - strip.clientWidth >= 1) s.wrap.hidden = false;}
    else if (strip.scrollWidth - strip.clientWidth - s.wrap.offsetWidth < 1) s.wrap.hidden = true; // beside the strip or in it, ⋯ takes its width
    // The selected tab comes into view when the selection moves to it, and again when the strip resizes.
    const selected = selectedOf(strip), width = strip.clientWidth;
    if (selected && (selected !== s.selected || width !== s.width)) reveal(strip, selected);
    s.selected = selected; s.width = width;
    const endFade = markSides(strip).includes("end");
    if (("fade" in s.wrap.dataset) !== endFade) {if (endFade) s.wrap.dataset.fade = ""; else delete s.wrap.dataset.fade;}
  }
  function refresh(strip) {
    pending.add(strip);
    if (frame) return;
    frame = requestAnimationFrame(() => {frame = 0; const list = [...pending]; pending.clear(); for (const s of list) measure(s);});
  }

  const resized = typeof ResizeObserver === "function" ? new ResizeObserver(entries => {
    for (const e of entries) {const strip = owner(e.target); if (strip) refresh(strip);}
  }) : null;
  const changed = new MutationObserver(records => {
    for (const r of records) {
      const strip = owner(r.target.nodeType === 1 ? r.target : r.target.parentElement);
      if (!strip) continue;
      if (r.type === "childList" && r.target === strip && !state.get(strip).edges && resized) {
        for (const n of r.addedNodes) if (n.nodeType === 1 && n.matches(".document-tab")) resized.observe(n);
        for (const n of r.removedNodes) if (n.nodeType === 1) resized.unobserve(n);
      }
      refresh(strip);
    }
  });
  // A vertical wheel turn over the tabs scrolls them sideways (VS Code, Altium); a trackpad's sideways swipe already does.
  function wheel(e) {
    const strip = e.currentTarget;
    if (e.ctrlKey || e.deltaX || !e.deltaY || strip.scrollWidth - strip.clientWidth < 1) return;
    e.preventDefault();
    strip.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  }

  function watch(strip) {
    if (!strip?.matches?.(STRIPS) || state.has(strip)) {if (strip && state.has(strip)) refresh(strip); return;}
    const s = {...moreButton(), selected: null, width: 0};
    state.set(strip, s);
    s.button.addEventListener("click", e => {e.stopPropagation(); menu(strip, s);});
    strip.addEventListener("scroll", () => refresh(strip), {passive: true});
    strip.addEventListener("wheel", wheel, {passive: false});
    resized?.observe(strip);
    for (const t of tabsOf(strip)) resized?.observe(t);
    changed.observe(strip, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-selected", "hidden"]});
    refresh(strip);
  }
  function edges(node) {
    if (!node || state.has(node)) {if (node) refresh(node); return;}
    state.set(node, {edges: true});
    node.addEventListener("scroll", () => refresh(node), {passive: true});
    resized?.observe(node);
    for (const c of node.children) resized?.observe(c);
    changed.observe(node, {childList: true, subtree: true, characterData: true});
    refresh(node);
  }
  // The editor's strips; others (the gallery's specimen) call watch() themselves.
  for (const strip of doc.querySelectorAll("#document-tabs, .pane-tabs")) watch(strip);
  return Object.freeze({watch, edges, refresh, reveal});
})();
