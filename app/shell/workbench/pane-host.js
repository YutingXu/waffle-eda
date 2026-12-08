"use strict";
// WafflePaneHost: manages editor canvases, split layout, sash drag/keyboard resizing,
// retained-frame ResizeObserver repaints, split captions/titles, and split state capture.
globalThis.WafflePaneHost = (() => {
  const G = globalThis;
  const SPLIT_KEY = "atrium-split-v1";
  const clampRatio = r => Math.min(.9, Math.max(.1, Number.isFinite(r) ? r : .5));
  const chromeAttribute = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };
  const chromeFlag = (node, name, value) => { if (node[name] !== value) node[name] = value; };
  const clonePaneState = s => s
    ? {refScale: s.refScale, hidden: new Set(s.hidden), layer: s.layer, layerMode: s.layerMode}
    : {refScale: 1, hidden: new Set(), layer: "Top", layerMode: "all"};

  // Selection follows component links across a schematic and its board.
  function linkedIds(target, source, ids) {
    if (target === source) return [...ids];
    const base = l => l.split("@")[0], links = new Set();
    for (const i of source.items) if (i.link && ids.has(i.id)) links.add(base(i.link));
    return links.size ? target.items.filter(i => i.link && links.has(base(i.link))).map(i => i.id) : [];
  }

  function create(primaryPane, hooks) {
    const panes = [primaryPane];
    let activePane = primaryPane, splitState = null, activeSashDrag = null;
    let lastSplitTitleKind, lastSplitTitleState, tabDropInstalled = false;
    const $ = id => document.getElementById(id);
    const {el} = G.WaffleNavCommon;

    const otherPane = () => panes[1] ? (activePane === panes[0] ? panes[1] : panes[0]) : null;

    function paneRepaint(p, cameraMoving = false, inFrame = false) {
      if (!p.view) return;
      if (cameraMoving && p === activePane && hooks.canDeferCameraRepaint(p)) return;
      p.version++;
      if (p.covered) return;
      if (p === activePane) hooks.markActiveDirty();
      if (!inFrame) hooks.schedule();
    }

    function paneCoverage(c, covered) {
      const p = panes.find(q => q.canvas === c);
      if (!p || !!p.covered === covered) return;
      p.covered = covered;
      if (!covered) { paneRepaint(p); hooks.navEmit("pane-revealed"); return; }
      hooks.onPaneCovered(p);
      G.WaffleCamera?.takeCamera?.(p.view);
      p.view.pausePaint?.();
    }

    function paneResized(p, rect) {
      const quiet = p.size?.width && p.size.height && (p === activePane ? !hooks.isActiveDirty() : p.sig === hooks.otherSig(p));
      p.size = {width: rect.width, height: rect.height};
      p.view?.resized?.(rect);
      if (quiet) p.view?.moving?.();
      p.version++;
      if (p === activePane) hooks.setActiveDirty();
    }

    const paneObserver = new ResizeObserver(entries => {
      let sized = false;
      for (const e of entries || []) {
        const p = panes.find(q => q.canvas === e.target);
        if (!p) continue;
        const w = e.contentRect.width, h = e.contentRect.height;
        p.view?.placed?.(p.canvas.offsetLeft, p.canvas.offsetTop);
        if (p.size?.width === w && p.size.height === h) continue;
        paneResized(p, e.contentRect);
        hooks.onPaneResized(p, e.contentRect);
        if (!p.covered) sized = true;
      }
      if (!sized) return;
      hooks.afterPaneResize();
    });

    function invalidateViews(d, items) {
      for (const p of panes) if (p.view && (p === activePane || p.docId === d.id)) p.view.invalidate(d, items);
    }

    function renderOther(trace) {
      const p = otherPane(), d = p && !p.covered && hooks.docById(p.docId);
      if (!d) return;
      const curDoc = hooks.doc(), same = d === curDoc, sig = hooks.otherSig(p);
      if (!same && sig === p.sig) return;
      p.sig = sig;
      const st = p.state, selectedIds = hooks.selectedIds(), ids = same ? selectedIds : new Set(linkedIds(d, curDoc, selectedIds));
      const opts = hooks.otherRenderOptions(d, p, st, ids, same);
      const started = trace ? performance.now() : 0;
      p.view.render(d, hooks.defs(), opts, p.size);
      if (trace && p.size?.width && p.size.height) trace.draw(p.canvas, started, performance.now());
    }

    function activatePane(p) {
      if (!p?.view || p === activePane) return;
      hooks.beforePaneSwitch();
      const prev = activePane, oldDoc = hooks.doc(), oldIds = new Set(hooks.selectedIds());
      hooks.rememberDocumentView();
      prev.docId = hooks.currentId();
      prev.state = hooks.getLivePaneState();
      prev.version++;
      hooks.resetTools();
      activePane = p;
      hooks.adoptActivePane(p);
      const d = hooks.doc();
      hooks.assignSelection(linkedIds(d, oldDoc, oldIds));
      G.WaffleExtensions?.notify("activeDocumentChanged");
      const tools = $("tools");
      if (tools) p.stage.append(tools);
      hooks.refresh();
      hooks.navEmit("document");
    }

    function counterpart() {
      const d = hooks.doc(), kind = d.kind === "pcb" ? "schematic" : "pcb", proj = hooks.project();
      return G.Waffle.preferredDocument(proj, kind, null)?.id
        || hooks.folder()?.documents().find(x => x.kind === kind)?.id
        || proj.documents.find(x => x !== d)?.id
        || d.id;
    }

    function saveSplit() {
      const split = splitState ? {...splitState, doc: otherPane()?.docId} : null;
      const f = hooks.folder();
      if (f) f.setView({split});
      else try { G.sessionStorage?.setItem(SPLIT_KEY, JSON.stringify(split)); } catch {}
    }

    function applySplitLayout() {
      const host = $("editor-panes"), second = panes[1];
      host?.classList.toggle("is-split", !!second);
      host?.classList.toggle("split-down", splitState?.orientation === "down");
      const first = panes[0].stage;
      first.style.flex = "";
      if (second) {
        const ratio = splitState.ratio, basis = `round(nearest,calc((100% - var(--s-2)) * ${ratio}),1px)`;
        if (G.CSS?.supports?.("flex-basis", "round(nearest,100%,1px)")) {
          first.style.flex = "0 1 " + basis;
          second.stage.style.flex = "1 1 0px";
        } else {
          first.style.flex = ratio + " 1 0px";
          second.stage.style.flex = (1 - ratio) + " 1 0px";
        }
        const sash = $("canvas-sash");
        sash?.setAttribute("aria-orientation", splitState.orientation === "down" ? "horizontal" : "vertical");
        sash?.setAttribute("aria-valuenow", String(Math.round(splitState.ratio * 100)));
      }
    }

    function bindSash(sash) {
      const host = $("editor-panes"), stacked = () => getComputedStyle(host).flexDirection === "column";
      const isRtl = () => !stacked() && getComputedStyle(host).direction === "rtl";
      sash.addEventListener("pointerdown", e => {
        if (e.button !== 0 || !splitState) return;
        e.preventDefault(); sash.classList.add("is-dragging");
        const token = activeSashDrag = {};
        let last = null, raf = 0;
        const apply = () => {
          raf = 0; const ev = last; if (!ev || !splitState || activeSashDrag !== token) return; last = null;
          const b = host.getBoundingClientRect(), down = stacked(), size = down ? b.height : b.width, min = down ? 120 : 240;
          const at = (down ? ev.clientY - b.top : isRtl() ? b.right - ev.clientX : ev.clientX - b.left) / size;
          splitState.ratio = size > 2 * min + 4 ? Math.min(1 - min / size, Math.max(min / size, at)) : .5;
          applySplitLayout();
        };
        const follow = ev => { last = {clientX: ev.clientX, clientY: ev.clientY}; if (!raf) raf = requestAnimationFrame(apply); };
        G.WafflePointerDrag.follow(sash, e, {move: follow, end: () => {
          if (raf) cancelAnimationFrame(raf);
          const valid = activeSashDrag === token && !!splitState;
          if (valid) apply();
          if (activeSashDrag === token) activeSashDrag = null;
          sash.classList.remove("is-dragging");
          if (valid) saveSplit();
        }});
      });
      sash.addEventListener("dblclick", () => { if (!splitState) return; splitState.ratio = .5; applySplitLayout(); saveSplit(); });
      sash.addEventListener("keydown", e => {
        if (!splitState) return;
        const down = stacked(), step = ({ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1})[e.key];
        if (!step || (down !== (e.key === "ArrowUp" || e.key === "ArrowDown"))) return;
        e.preventDefault(); e.stopPropagation();
        const dir = isRtl() ? -step : step;
        splitState.ratio = clampRatio(splitState.ratio + dir * .02);
        applySplitLayout(); saveSplit();
      });
    }

    function openSplit(orientation = "right", docId = null, {focus = true, ratio, refit = true, quiet = false, savedView = null, savedState = null, _retry = false} = {}) {
      const session = hooks.folder(), requested = docId || counterpart();
      if (!_retry && session?.getDocumentRef(requested) && !hooks.docById(requested)) {
        return session.ensureDocument(requested, {purpose: "view"}).then(
          () => hooks.folder() === session && hooks.docById(requested) && openSplit(orientation, requested, {focus, ratio, refit, quiet, savedView, savedState, _retry: true}),
          e => hooks.info(e.message)
        );
      }
      if (panes[1]) {
        splitState.orientation = orientation;
        if (ratio !== undefined) splitState.ratio = clampRatio(ratio);
        applySplitLayout();
        if (docId && focus) { const p = panes[1]; if (activePane !== p) activatePane(p); hooks.selectDocument(docId); }
        else if (docId) showInOther(docId);
        saveSplit(); syncSplit(); return;
      }
      const host = $("editor-panes"); if (!host) return;
      const id = hooks.docById(docId) ? docId : counterpart(), d = hooks.docById(id);
      const stage = el("div", null, "split-pane"), c = el("canvas", null, "ui-viewport"), sash = el("div", null, "split-sash");
      stage.id = "canvas-stage-2"; stage.setAttribute("role", "region");
      c.id = "canvas-2"; c.dataset.interaction = "design"; c.tabIndex = 0; c.setAttribute("aria-label", "Second design canvas"); stage.append(c);
      sash.id = "canvas-sash"; sash.tabIndex = 0; sash.setAttribute("role", "separator"); sash.setAttribute("aria-label", "Resize split editor");
      sash.setAttribute("aria-valuemin", "10"); sash.setAttribute("aria-valuemax", "90");
      host.append(sash, stage);
      const saved = hooks.documentViews().get(id), paneState = savedState || saved;
      const p = {
        canvas: c, stage, view: G.WaffleCanvas.create(c), docId: id, version: 0, sig: "",
        state: clonePaneState(paneState)
      };
      panes.push(p);
      p.view.saveWritePending?.(hooks.isSavePending());
      p.view.onRepaint?.(cameraMoving => paneRepaint(p, cameraMoving));
      splitState = {orientation, ratio: clampRatio(ratio)};
      applySplitLayout();
      hooks.bindCanvas(c); bindSash(sash); paneObserver.observe(c);
      const camView = savedView || saved?.view;
      if (!refit && camView) p.view.restoreCamera(camView);
      else { p.view.fit(d, hooks.defs()); p.state.refScale = p.view.scale() || 1; }
      if (refit && activePane === panes[0]) hooks.fit();
      if (focus) { activatePane(p); p.canvas.focus(); } else { hooks.refresh(); hooks.navEmit("panes"); }
      saveSplit();
      if (!quiet) hooks.info("Split " + (orientation === "down" ? "down" : "right") + " · " + d.name);
    }

    function closeSplit(quiet = false, remember = true) {
      const p = panes[1]; if (!p) return;
      activeSashDrag = null;
      hooks.beforePaneSwitch();
      const first = panes[0], docViews = hooks.documentViews();
      if (activePane === p) {
        if (first.state) docViews.set(first.docId, {view: first.view.camera(), ...first.state});
        const cam = hooks.view().camera();
        hooks.resetTools();
        activePane = first;
        first.docId = hooks.currentId();
        hooks.adoptPrimaryAfterSplitClose(first, cam);
        const tools = $("tools");
        if (tools) first.stage.append(tools);
      } else if (hooks.docById(p.docId)) {
        docViews.set(p.docId, {view: p.view.camera(), ...p.state});
      }
      paneObserver.unobserve?.(p.canvas);
      G.WaffleCanvasGPU?.release?.(p.view.internals());
      p.view.dispose(); p.stage.remove(); $("canvas-sash")?.remove();
      p.view = null; panes.length = 1; splitState = null; applySplitLayout();
      // Close 3D after detaching p.stage and shrinking panes so Waffle3D.close's focus restore cannot re-enter activatePane(p).
      G.Waffle3D?.close?.(p.stage);
      for (const n of document.querySelectorAll(".pane-caption")) n.remove();
      if (remember) saveSplit();
      if (!quiet) { hooks.refresh(); hooks.canvas().focus(); hooks.info("Split closed"); }
      hooks.navEmit("panes");
    }

    function validatePanes() {
      const other = otherPane();
      if (other && !hooks.docById(other.docId)) closeSplit(true);
    }
    function restoreSplit() {
      let saved = null;
      try { saved = JSON.parse(G.sessionStorage?.getItem(SPLIT_KEY) || "null"); } catch {}
      if (saved && hooks.docById(saved.doc)) openSplit(saved.orientation === "down" ? "down" : "right", saved.doc, {focus: false, ratio: saved.ratio});
    }

    function syncSplitTitles(force = false) {
      const isSplit = !!panes[1], kind = hooks.doc().kind;
      if (!force && lastSplitTitleKind === kind && lastSplitTitleState === isSplit) return;
      lastSplitTitleKind = kind; lastSplitTitleState = isSplit;
      const C = G.WaffleNavCommon;
      const toggle = document.querySelector('.editor-tabbar [data-action="split-toggle"]');
      if (toggle) {
        const label = isSplit ? "Close split" : "Split editor right";
        C?.shortcutTitle(toggle, label, hooks.shortcutBinding("split-toggle", kind));
        toggle.setAttribute("aria-label", label);
      }
      const counterpartLabel = hooks.isPcb() ? "Split with Schematic" : "Split with Board";
      const label = G.WaffleI18n?.text?.(counterpartLabel, "menu") ?? counterpartLabel;
      for (const n of document.querySelectorAll('[data-action="split-counterpart"]')) {
        if (n.getAttribute("role") === "menuitem") {
          if (n.textContent !== label) n.textContent = label;
        } else {
          C?.shortcutTitle(n, label, hooks.shortcutBinding("split-counterpart", kind));
          n.setAttribute("aria-label", label);
        }
      }
    }

    function syncSplit() {
      const second = panes[1], other = otherPane(), toggle = document.querySelector('.editor-tabbar [data-action="split-toggle"]');
      if (toggle) chromeAttribute(toggle, "aria-pressed", String(!!second));
      syncSplitTitles();
      for (const n of document.querySelectorAll('[data-action="split-close"]')) chromeFlag(n, "disabled", !second);
      const curId = hooks.currentId();
      for (const t of document.querySelectorAll("#document-tabs [data-tab]")) {
        const inOther = other && t.dataset.tab === other.docId && t.dataset.tab !== curId;
        if (inOther && t.dataset.pane !== "other") t.dataset.pane = "other";
        if (!inOther && t.dataset.pane) delete t.dataset.pane;
      }
      for (const p of panes) {
        p.stage.classList.toggle("is-active", !!second && p === activePane);
        let cap = [...p.stage.children].find(n => n.classList.contains("pane-caption"));
        if (!second) { cap?.remove(); continue; }
        const d = hooks.docById(p === activePane ? curId : p.docId);
        if (!cap) { cap = el("div", null, "pane-caption"); cap.setAttribute("aria-hidden", "true"); cap.append(el("i"), el("span")); p.stage.append(cap); }
        const name = d?.name || "";
        if (cap.lastChild.textContent !== name) cap.lastChild.textContent = name;
        if (cap.title !== name) cap.title = name;
        if (p !== panes[0]) chromeAttribute(p.stage, "aria-label", (name || "Design") + " (second view)");
      }
      const T = G.WaffleSplitTabs;
      if (T) T.sync(); else if (second) G.WaffleLazy?.need?.("WaffleSplitTabs").then(() => syncSplit(), () => {});
      const F = G.WaffleSplitFollow;
      if (F) F.sync(); else if (second) G.WaffleLazy?.need?.("WaffleSplitFollow").then(() => syncSplit(), () => {});
    }

    // Show a document in the inactive split pane without activating it (cross-probe keeps focus).
    function showInOther(id) {
      const p = otherPane(); if (!p?.view || !hooks.docById(id)) return false;
      if (p.docId !== id) {
        G.WaffleCamera?.stopWheel?.(p.view);
        const docViews = hooks.documentViews();
        if (p.state && hooks.docById(p.docId)) docViews.set(p.docId, {view: p.view.camera(), ...p.state});
        const saved = docViews.get(id); p.docId = id; p.sig = "";
        p.state = clonePaneState(saved);
        if (saved) p.view.restoreCamera(saved.view); else { p.view.fit(hooks.docById(id), hooks.defs()); p.state.refScale = p.view.scale() || 1; }
        syncSplit(); saveSplit(); hooks.navEmit("panes");
      }
      p.version++; hooks.schedule(); return true;
    }

    function captureSplitState() {
      if (!splitState || !panes[1]) return null;
      const liveState = hooks.getLivePaneState();
      const curId = hooks.currentId();
      return {
        orientation: splitState.orientation,
        ratio: splitState.ratio,
        primary: panes[0] === activePane ? curId : panes[0].docId,
        secondary: panes[1] === activePane ? curId : panes[1].docId,
        primaryView: panes[0].view?.camera?.() || null,
        secondaryView: panes[1].view?.camera?.() || null,
        primaryState: panes[0] === activePane ? liveState : (panes[0].state ? clonePaneState(panes[0].state) : null),
        secondaryState: panes[1] === activePane ? liveState : (panes[1].state ? clonePaneState(panes[1].state) : null),
        activePaneIndex: activePane === panes[1] ? 1 : 0
      };
    }

    function installTabDrop() {
      if (tabDropInstalled || !G.WaffleTabDrop) return;
      G.WaffleTabDrop.install({
        panes, docById: hooks.docById, activatePane, selectDocument: hooks.selectDocument,
        openSplit, showInOther, info: hooks.info, el,
        splitState: () => splitState, activePane: () => activePane, current: hooks.currentId, canvas: hooks.canvas
      });
      tabDropInstalled = true;
    }

    return {
      panes,
      activePane: () => activePane,
      otherPane,
      splitState: () => splitState,
      paneObserver,
      paneRepaint,
      paneCoverage,
      paneResized,
      invalidateViews,
      renderOther,
      activatePane,
      saveSplit,
      openSplit,
      closeSplit,
      validatePanes,
      restoreSplit,
      syncSplitTitles,
      syncSplit,
      showInOther,
      captureSplitState,
      installTabDrop
    };
  }

  return Object.freeze({create, linkedIds, clampRatio, chromeAttribute, chromeFlag});
})();
