"use strict";

// A live editor view brings its rendering, editing and status services online once.
// Home can open Preferences and the library independently of these services.
globalThis.WaffleEditorDemand = (() => {
  function attach(host, loader) {
    const d = globalThis.document, requested = new Set();
    const boardModules = [...loader.board(), "WaffleCanvasFast", "WaffleConnectivityLive", "WaffleDRCView"];
    let boardRequested = false;
    const visible = () => d.visibilityState !== "hidden" && globalThis.WafflePower?.visible?.() !== false;
    const demand = name => {
      if (requested.has(name)) return;
      requested.add(name);
      loader.need(name).catch(() => {
        requested.delete(name);
        if (boardModules.includes(name)) boardRequested = false;
      });
    };
    // Generated menu commands may have a user binding even before Search opens.
    const keys = globalThis.WaffleKeymap;
    let restoringShortcuts = false;
    const menuShortcuts = () => {
      if (restoringShortcuts ||
          !keys?.unregisteredBindings?.().some(id => /^(?:menu|power):/.test(id))) return;
      restoringShortcuts = true;
      loader.need("WafflePalettePersonal").then(P => P.restoreShortcuts())
        .catch(() => {}).finally(() => {restoringShortcuts = false;});
    };
    keys?.onChange(menuShortcuts);
    menuShortcuts();
    let lastDoc, lastProject, warmedDoc, warmedProject, warmToken = 0, stopHint;
    const geometry = new WeakMap();
    function prepareCanvasGeometry(project) {
      const idle = globalThis.WaffleIdle;
      if (!idle || !host.prepareBoardGeometry) return;
      for (const root of host.canvasGeometryRoots?.() || []) {
        if (!host.hasBoardArtwork(root) || geometry.get(root) === project) continue;
        geometry.set(root, project);
        const active = () => visible() && !host.isStarter?.() && host.project() === project &&
          host.canvasGeometryRoots().includes(root) && host.hasBoardArtwork(root);
        // The first frame uses the physical primitive producer directly. Index its committed view after that frame.
        idle.afterFrame(() => idle.idle(async () => {
          try {
            const view = active() && await host.prepareBoardGeometry(root);
            if (view && active()) {
              if (root.kind === "panel") globalThis.WafflePanel?.bindGeometry?.(root, view);
              host.redraw(true);
              return;
            }
          } catch (error) { globalThis.console?.error?.(error); }
          if (geometry.get(root) === project) geometry.delete(root);
        }));
      }
    }
    // The warmed pair only skips a repeat warm; it must not outlive the project (a closed project is collected).
    function stopQueryWarm() {
      warmToken++;
      warmedDoc = warmedProject = undefined;
      globalThis.WaffleDesignWorker?.cancelWarm?.(host);
    }
    function warmQueryIndex(project, view) {
      if (!visible() || host.isStarter?.() || globalThis.WafflePower?.efficient?.()) {
        stopQueryWarm();
        return;
      }
      if (project !== warmedProject) warmedDoc = warmedProject = undefined;
      if (!view || (view.kind !== "pcb" && view.kind !== "schematic") || !view.items?.length) return;
      if (view === warmedDoc && project === warmedProject) return;
      const token = ++warmToken;
      const eligible = () => token === warmToken && visible() && !host.isStarter?.() && !globalThis.WafflePower?.efficient?.() &&
        host.project() === project && host.doc() === view;
      const trigger = () => {
        if (!eligible()) return;
        loader.need("WaffleDesignWorker").then(w => {
          if (!eligible()) return;
          warmedDoc = view;
          warmedProject = project;
          w.warm?.(host, view.id);
        }).catch(() => {});
      };
      const idle = globalThis.WaffleIdle;
      if (idle?.afterFrame) idle.afterFrame(() => idle.idle(trigger));
      else trigger();
    }
    function currentView() {
      if (!visible()) { stopQueryWarm(); return; }
      const p = host.project(), view = host.doc();
      if (!view || !p) return;
      prepareCanvasGeometry(p);
      if (p.multichannel) demand("WaffleMultichannel");
      // What follows an edit is there before the edit, however the project arrived (WaffleCommit refuses it otherwise).
      if (p !== lastProject) for (const name of globalThis.WaffleCommit.needs(p)) if (!globalThis[name]) demand(name);
      if (!requested.has("WaffleSyncStatus") && p.documents.some(x => x.kind === "pcb") && p.documents.some(x => x.kind === "schematic"))
        demand("WaffleSyncStatus");
      const visibleKind = kind => view.kind === kind || host.panes?.().some(pane => host.docById?.(pane.docId)?.kind === kind);
      if (!requested.has("WaffleCanvasBoardBatches") && visibleKind("pcb") && p.documents.some(d => globalThis.WaffleCanvas?.needsBoardBatches(d))) demand("WaffleCanvasBoardBatches");
      if (!boardRequested && visibleKind("pcb")) {
        boardRequested = true;
        for (const name of boardModules) demand(name);
      }
      // Schematic sheets use the same retained artwork (selection and edit frames repaint only the
      // damaged boxes), so a project opened straight onto a sheet does not repaint whole sheets.
      if (!requested.has("WaffleCanvasFast") && visibleKind("schematic")) demand("WaffleCanvasFast");
      // Rotate and mirror act at once, also in a drag.
      if (visibleKind("schematic")) for (const name of ["WaffleConnectionPreview", "WaffleSchPlace"]) demand(name);
      if (!requested.has("WaffleDrawingUI") && visibleKind("drawing")) demand("WaffleDrawingUI");
      warmQueryIndex(p, view);
      if (view === lastDoc && p === lastProject) return;
      if (p !== lastProject && !requested.has("WaffleMultichannel") && p.documents.some(s => s.kind === "schematic" && s.items?.some(i => i.kind === "sheetsymbol")))
        demand("WaffleMultichannel");
      lastDoc = view;
      lastProject = p;
      for (const name of ["WaffleUndoStore", "WaffleCamera", "WaffleMotion", "WaffleVSKeys", "WaffleDocTabs", "WaffleTabOverflow", "WaffleGuides", "WaffleInsightsUI"]) demand(name);
    }
    function hint(event) {
      const control = event.target?.closest?.("[data-action]");
      if (!control || (event.relatedTarget?.nodeType && control.contains(event.relatedTarget))) return;
      stopHint?.();
      if (event.type === "pointerout" || event.type === "focusout" || !visible() || globalThis.WafflePower?.efficient?.()) return;
      const action = control.dataset.action;
      if (["bom", "library-panel", "footprint-wizard", "symbol-wizard", "command-palette"].includes(action))
        stopHint = loader.prefetch(loader.forAction(action, host.doc()?.kind) || []);
      else if (globalThis.WaffleSchObjects?.handles(action)) stopHint = loader.prefetch("WaffleSchObjectTools");
    }
    for (const type of ["pointerover", "pointerout", "focusin", "focusout"]) d.addEventListener(type, hint);
    const change = () => { loader.cancelPrefetch(); currentView(); };
    host.on?.("change", change, {frame: true});
    host.on?.("replace", change);
    host.on?.("document", change);
    host.on?.("panes", change);
    host.on?.("pane-revealed", () => prepareCanvasGeometry(host.project()));
    globalThis.WafflePower?.onChange?.(currentView);
    d.addEventListener("visibilitychange", currentView);
    currentView();
  }
  return {attach};
})();
