"use strict";
// Document views (lazy): tabs that are not documents, such as the Rules and Constraints Editor, hosted in an editor
// pane beside the documents. A view covers its pane's canvas and has a tab in the document strip, or in its
// pane's strip while the editor is split (split-tabs.js calls decorate() after each render). Choosing a document
// in that pane shows the canvas again; the view keeps its tab until it is closed (its ×, a middle click, or Delete
// on the focused tab). One view per id; opening an open view shows it. A view's canClose() is asked first when
// the user closes its tab: false keeps the tab (an editor with unsaved changes asks, then closes itself).
// close(id) always closes. A project switch (shell/project-io-staging/leave-project.js) asks mayDiscard() first: each view's own
// mayDiscard() (an editor with unsaved changes shows its tab and asks) may refuse, and the project stays. The switch
// asks again just before it commits; a view answers again only for work changed since. keep() tells each view the
// switch stopped, so the next one asks afresh. The switch (the nav host's "replace") then closes every view here: a view or an editor draft built for the old project must not act
// on the next one (a Save would write the part into it). The host marks a replace that keeps the same project
// ({sameProject:true}: an undo-tree branch switch, a workspace window's mirror refresh), and the views stay.
// showCanvas() hides the views over the active pane's canvas.
//
// A view's unsaved() says, asking nobody, whether its mayDiscard() would ask (read by the switch's unsaved()).
//
//   WaffleDocViews.open(id, {title, icon?, mount(el), onClose?, canClose?, mayDiscard?, unsaved?, keep?}) -> the view's element (mount runs once)
//   WaffleDocViews.show(id) / hide(id) / close(id) / isOpen(id) / decorate() / showCanvas() / mayDiscard() -> false keeps the project / keep()
globalThis.WaffleDocViews = (() => {
  const G = globalThis, views = new Map(), MIME = "application/x-atrium-document-view";
  const D = () => G.document;
  const host = () => G.WaffleNavHost || null;
  const panes = () => host()?.panes?.() || [];
  const split = () => panes().length > 1;
  const activeIndex = () => Math.max(0, panes().findIndex(p => p.active));
  const stageOf = k => panes()[k]?.canvas?.parentElement || D()?.getElementById("canvas-stage") || null;
  function el(tag, text, cls) { return WaffleNavCommon.elementIn(D(), tag, text, cls); }

  function open(id, o = {}) {
    let v = views.get(id);
    if (!v) {
      const box = el("div", null, "doc-view");
      box.id = "doc-view-" + id; box.setAttribute("role", "tabpanel");
      box.setAttribute("aria-labelledby", "doc-view-tab-" + id); box.dataset.view = id; box.hidden = true;
      v = {id, title: o.title || id, tip: o.tip || o.title || id, icon: o.icon || "book", pane: activeIndex(), el: box, onClose: o.onClose || null, onShow: o.onShow || null, onHide: o.onHide || null, canClose: o.canClose || null, mayDiscard: o.mayDiscard || null, unsaved: o.unsaved || null, keep: o.keep || null, tab: null};
      views.set(id, v);
      place(v);
      o.mount?.(box);
      const editor = box.querySelector(":scope > dialog");
      if (editor?.unsaved) {
        v.editor = editor;
        v.draft = G.WaffleProjectSession.holdDraft(host());
      }
    } else {
      if (o.title != null && o.title !== v.title) {
        v.title = o.title;
        if (o.tip != null) v.tip = o.tip;
        if (v.tab) {
          v.tab.title = v.tip;
          const label = v.tab.querySelector(":scope > span:not(.view-tab-close)");
          if (label) label.textContent = v.title;
        }
      } else if (o.tip != null && o.tip !== v.tip) {
        v.tip = o.tip;
        if (v.tab) v.tab.title = v.tip;
      }
      if (o.onShow !== undefined) v.onShow = o.onShow;
      if (o.onHide !== undefined) v.onHide = o.onHide;
    }
    show(id);
    return v.el;
  }
  // A view stays in a pane that exists (the second pane closed: it moves to the first).
  function place(v) {
    if (v.pane >= panes().length) v.pane = 0;
    const stage = stageOf(v.pane);
    if (stage && v.el.parentElement !== stage) stage.append(v.el);
  }
  function show(id) {
    const v = views.get(id); if (!v) return;
    const hidden = [];
    for (const w of views.values()) if (w !== v && w.pane === v.pane && !w.el.hidden) { w.el.hidden = true; hidden.push(w); }
    const wasHidden = v.el.hidden;
    if (v.pane !== activeIndex()) {
      const canvas = panes()[v.pane]?.canvas;
      if (canvas) { canvas.inert = false; canvas.focus(); }
    }
    // The canvas that the view covers had the keyboard (a click on the view's tab, a key): the view has it now.
    const canvas = panes()[v.pane]?.canvas, keys = !!canvas && D().activeElement === canvas;
    place(v); v.el.hidden = false; decorate();
    for (const w of hidden) try { w.onHide?.(); } catch { /* the view's own state */ }
    if (wasHidden) try { v.onShow?.(); } catch { /* the view's own state */ }
    if (keys && [canvas, D().body].includes(D().activeElement)) focusPane(canvas);
  }
  function hide(id) {
    const v = views.get(id); if (!v || v.el.hidden) return;
    v.el.hidden = true; decorate(); if (!host()?.focusMoved?.()) host()?.canvas?.()?.focus?.();
    try { v.onHide?.(); } catch { /* the view's own state */ }
  }
  function close(id, detail = {}) {
    const v = views.get(id); if (!v) return;
    const doc = D(), focused = doc.activeElement;
    const restoreFocus = !focused || focused === doc.body || v.el.contains(focused) || v.tab?.contains(focused);
    views.delete(id); v.el.remove();
    const strip = v.tab?.parentElement, motion = G.WaffleSpatialMotion;
    if (strip && motion) motion.tabLayout(strip, () => v.tab.remove()); else v.tab?.remove();
    decorate();
    try { v.onClose?.(detail); } catch { /* the view's own clean-up */ }
    // A delayed close leaves focus on any control the user has already reached.
    if (restoreFocus && (doc.activeElement === focused || doc.activeElement === doc.body)) {
      host()?.canvas?.()?.focus?.({preventScroll:true});
    }
  }
  // A first save needs its project in front. Keep the original views out of the other
  // project's reach until their owner returns, even if another window cancels Quit later.
  let parkedOwner = null;
  function parkForClose() {
    if (parkedOwner) throw Error("Another project is still saving.");
    const parked = [...views.values()].filter(v => v.editor?.open && v.editor.unsaved());
    if (!parked.length) return;
    const h = host(), owner = h.activeSession();
    parkedOwner = owner;
    for (const v of parked) { views.delete(v.id); v.el.remove(); v.tab?.remove(); }
    decorate();
    let off;
    return function resume() {
      if (h.activeSession() !== owner) {
        // A refused switch back leaves the views with their owner until it is shown again.
        off ??= h.on("replace", resume);
        return;
      }
      off?.(); parkedOwner = null;
      for (const v of parked) views.set(v.id, v);
      decorate();
      h.syncHostDirty();
    };
  }
  // The tab's ×, a middle click or Delete: the view may keep itself open.
  function ask(v) { if (v.canClose?.() !== false) close(v.id); }
  // A project switch: every view may let its work go (false: one kept it, and the project stays).
  function mayDiscard() { for (const v of [...views.values()]) if (v.mayDiscard?.() === false) { keep(); return false; } return true; }
  const unsaved = () => [...views.values()].some(v => v.unsaved?.());
  // The switch stopped (a later prompt was cancelled, or the open failed): forget the views' answers.
  function keep() { for (const v of views.values()) try { v.keep?.(); } catch { /* the view's own state */ } }
  function showCanvas() { const k = activeIndex(); for (const v of views.values()) if (v.pane === k && !v.el.hidden) hide(v.id); }
  function focusPane(canvas) {
    const v = [...views.values()].find(view => !view.el.hidden && view.el.parentElement === canvas.parentElement);
    if (!v) {canvas.focus({preventScroll:true}); return;}
    if (v.pane !== activeIndex()) show(v.id);
    const target = ['canvas[tabindex="0"],pre[tabindex="0"],[role=treeitem][tabindex="0"],[role=grid][tabindex="0"]', '[tabindex="0"]:not(button,[role=separator])', "button:enabled"]
      .map(list => [...v.el.querySelectorAll(list)].find(G.WaffleUI.available)).find(Boolean);
    if (target) target.focus({preventScroll:true}); else v.tab?.focus();
  }
  function tabOf(v) {
    if (v.tab) return v.tab;
    const t = el("button", null, "document-tab ui-document-tab view-tab ui-tab");
    t.type = "button"; t.id = "doc-view-tab-" + v.id; t.setAttribute("role", "tab");
    const closeKey = G.WaffleKeymap?.mac ? "Backspace" : "Delete";
    t.setAttribute("aria-controls", v.el.id); t.setAttribute("aria-keyshortcuts", "Delete Backspace");
    v.closing = "Press " + (G.WaffleKeymap?.display(closeKey, true) || "Delete") + " to close this tab.";
    t.dataset.view = v.id; t.title = v.tip; t.draggable = true;
    t.addEventListener("dragstart", event => {
      if (!event.dataTransfer) return;
      event.dataTransfer.setData(MIME, v.id);
      event.dataTransfer.effectAllowed = "move";
    });
    const x = el("span", null, "view-tab-close ui-chrome-action ui-chrome-action-compact");
    x.setAttribute("aria-hidden", "true");
    x.title = "Close";
    const dot = el("span", null, "ui-dot"); dot.dataset.tone = "warning"; x.append(dot);
    t.append(G.WaffleNavCommon.icon(v.icon), el("span", v.title), x);
    t.addEventListener("click", e => { e.stopPropagation(); if (e.target.closest(".view-tab-close")) ask(v); else show(v.id); });
    t.addEventListener("auxclick", e => { if (e.button === 1) { e.preventDefault(); ask(v); } });
    t.addEventListener("keydown", e => { if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); e.stopPropagation(); ask(v); } });
    return v.tab = t;
  }
  // Each view's tab in its strip: the document strip, or its pane's strip while split.
  function decorate() {
    const d = D(); if (!d) return;
    for (const v of views.values()) place(v);
    const h = host(), shown = [...views.values()].filter(v => !v.el.hidden), openPanes = panes();
    d.body.classList.toggle("document-view-active", shown.some(v => v.pane === activeIndex()));
    openPanes.forEach((pane, index) => {
      const under = shown.some(v => v.pane === index), stage = pane.canvas.parentElement;
      // The tool bar and canvas are covered by the document view. Remove them
      // from the accessibility tree and the Tab order until the canvas returns.
      if (pane.canvas.inert !== under) pane.canvas.inert = under;
      h?.paneCoverage?.(pane.canvas, under);
      const toolbar = stage.querySelector(":scope > .active-bar");
      if (toolbar && toolbar.inert !== under) toolbar.inert = under;
      if (stage.id === "canvas-stage" && openPanes.length === 1) {
        stage.setAttribute("role", under ? "group" : "tabpanel");
        if (under) stage.removeAttribute("aria-labelledby"); else stage.setAttribute("aria-labelledby", "current-document-tab");
        // The canvas never shows a document without its tab. An imported project opens on its report with every
        // tab closed (import-reports.js showImport): closing the report, or choosing the document under it,
        // opens that document's tab.
        const tab = !under && pane.docId ? d.querySelector('#document-tabs > [data-tab="' + CSS.escape(pane.docId) + '"]') : null;
        if (tab?.hidden) { if (G.WaffleVSKeys) G.WaffleVSKeys.show(pane.docId); else tab.hidden = false; }
      }
    });
    for (const strip of d.querySelectorAll("#document-tabs, .pane-tabs")) {
      const pane = +(strip.dataset.pane || 0), active = shown.some(v => v.pane === pane);
      for (const n of strip.querySelectorAll("[data-tab]")) {
        n.classList.toggle("is-under-view", active);
        if (!openPanes[pane]?.docId) continue;
        const selected = !active && n.dataset.tab === openPanes[pane].docId;
        n.setAttribute("aria-selected", String(selected));
        n.tabIndex = selected ? 0 : -1;
      }
    }
    for (const v of views.values()) {
      const strip = split() ? d.querySelector('.pane-tabs[data-pane="' + v.pane + '"]') : d.getElementById("document-tabs");
      if (!strip) continue;
      const t = tabOf(v), nextDocument = [...strip.querySelectorAll(":scope > [data-tab]")].find(tab => tab.dataset.tab === v.before);
      const before = nextDocument || strip.querySelector(":scope > :is(.ui-tab-strip-end,.pane-arrange,.pane-close)");
      let next = t.nextElementSibling;
      while (next?.dataset.view) next = next.nextElementSibling;
      if (t.parentElement !== strip || next !== before) {
        const insert = () => strip.insertBefore(t, before || null), motion = G.WaffleSpatialMotion;
        if (motion) motion.tabLayout(strip,insert); else insert();
      }
      const on = !v.el.hidden;
      t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; t.classList.toggle("is-shown", on);
      const changed = !!v.editor?.open && v.editor.unsaved();
      t.toggleAttribute("data-unsaved", changed); t.setAttribute("aria-description", (changed ? "Unsaved changes. " : "") + v.closing);
    }
    for (const strip of d.querySelectorAll(".pane-tabs")) G.WaffleSplitTabs?.ownTabs(strip);
  }
  function rememberOrder(strip) {
    let before;
    for (const tab of [...strip.querySelectorAll(":scope > .document-tab")].reverse()) {
      if (tab.dataset.tab) before = tab.dataset.tab;
      else if (views.has(tab.dataset.view)) views.get(tab.dataset.view).before = before;
    }
  }
  function move(id, pane) {
    const v = views.get(id);
    if (!v || !panes()[pane]) return;
    if (pane !== v.pane) {
      v.pane = pane;
      v.before = undefined;
    }
    show(id);
  }
  // Choosing a document in a pane (its tab, the Explorer, a shortcut) shows that pane's canvas again.
  function documentChosen(e) {
    const t = e.target.closest?.("#document-tabs [data-tab], .pane-tab[data-tab]"); if (!t) return;
    const k = split() ? +(t.closest(".pane-tabs")?.dataset.pane ?? activeIndex()) : 0;
    for (const v of views.values()) if (v.pane === k && !v.el.hidden) hide(v.id);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("click", documentChosen, true);
    G.WaffleNavCommon?.ready?.(h => {
      h.on?.("document", () => { showCanvas(); decorate(); });
      h.on?.("panes", decorate);
      // Board revisions share the project session. Retire clean editors on a
      // draft switch (including undo), but never throw away unsaved work.
      h.on?.("change", () => {
        for (const v of views.values()) if (v.editor && !v.draft() && !v.editor.unsaved()) close(v.id);
      });
      h.on?.("replace", detail => { if (!detail?.sameProject) for (const id of [...views.keys()]) close(id, {reason: "replace"}); });
    });
  }
  // A participant of every project switch, after what commits its input (shell/project-io-staging/leave-project.js); a same-project replace keeps the views.
  // A second close must wait for the detached editors. The temporary project
  // switches and the save reopening its own folder may proceed.
  const waiting = t => !!parkedOwner && !t.sameProject && t.reason !== "activate";
  G.WaffleLeaveProject?.register("editor-tabs", {order: G.WaffleLeaveProject.order.tabs, ask: t => !waiting(t) && (t.sameProject || t.inactive || mayDiscard()),
    unsaved: t => waiting(t) || !t.sameProject && !t.inactive && unsaved(), label: () => [...views.values()].find(v => v.unsaved?.())?.title,
    keep: t => { if (!t.inactive) keep(); }});
  return Object.freeze({open, show, hide, close, decorate, showCanvas, mayDiscard, keep, focusPane, rememberOrder, move,
    parkForClose, get parkedOwner() { return parkedOwner; }, isOpen: id => views.has(id), isShown: id => !!views.get(id) && !views.get(id).el.hidden});
})();
