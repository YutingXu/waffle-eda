"use strict";
// ProjectSession, ProjectScope and WeakMap-backed ProjectCache:
// The single source of truth for one open project inside a workbench window.
// Every per-project resource (model, active document, selection, camera views,
// split layout, tab state, undo/autosave controllers, file/folder session,
// active-view scope rotated on replace, and close-time onDispose finalizers)
// belongs to a ProjectSession and is released cleanly on dispose().
globalThis.WaffleProjectSession = (() => {
  const G = globalThis;
  let seq = 0;

  // Abortable lifetime scope: register disposers or observe AbortSignal;
  // dispose() is idempotent and isolates disposer errors so cleanup always completes.
  function createScope() {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const disposers = new Set();
    let disposed = false;
    return {
      get disposed() { return disposed; },
      get signal() { return controller ? controller.signal : {aborted: disposed}; },
      add(fn) {
        if (typeof fn !== "function") return () => {};
        if (disposed) { try { fn(); } catch (e) { G.console?.error?.(e); } return () => {}; }
        disposers.add(fn);
        return () => disposers.delete(fn);
      },
      dispose(detail) {
        if (disposed) return;
        disposed = true;
        if (controller && !controller.signal.aborted) {
          try { controller.abort(); } catch (e) { G.console?.error?.(e); }
        }
        const list = [...disposers];
        disposers.clear();
        for (let i = list.length - 1; i >= 0; i--) {
          try { list[i](detail); } catch (e) { G.console?.error?.(e); }
        }
      }
    };
  }

  // Per-project WeakMap cache store: caches keyed by project object auto-evict on GC
  // when a project is closed, and stay warm across project switches while open.
  function createCacheStore() {
    const store = new WeakMap();
    return {
      get(project, key, create) {
        if (!project || typeof project !== "object") return create ? create() : undefined;
        let map = store.get(project);
        if (!map) {
          if (!create) return undefined;
          map = new Map();
          store.set(project, map);
        }
        if (map.has(key)) return map.get(key);
        if (!create) return undefined;
        const value = create(project);
        map.set(key, value);
        return value;
      },
      has(project, key) {
        return !!(project && typeof project === "object" && store.get(project)?.has(key));
      },
      delete(project, key) {
        return !!(project && typeof project === "object" && store.get(project)?.delete(key));
      },
      clear(project) {
        if (project && typeof project === "object") store.delete(project);
      }
    };
  }

  function isNativeFolderSession(fs) { return !!(fs?.folder && fs.nativeHost); }
  function isNativeImportSession(fs) { return !!(fs?.imported && G.WaffleHost); }
  function foreignReviewNeeded(imp, dirty) {
    return !!(imp && (!imp.exported && imp.state !== "exported" && imp.state !== "export-preferred" || dirty));
  }

  function create(project, currentId, o = {}) {
    const id = o.id || (G.WaffleUUIDv7?.next ? G.WaffleUUIDv7.next() : "proj-" + (++seq));
    const finalizers = new Set();
    return {
      id,
      project,
      current: currentId,
      starter: !!o.starter,
      dirty: !!o.dirty,
      revision: o.revision || 0,
      authoredRevision: o.authoredRevision || 0,
      fileSession: o.fileSession || {},
      documentViews: o.documentViews || new Map(),
      defs: o.defs || null,
      defsKey: o.defsKey || null,
      hidden: o.hidden || new Set(),
      layer: o.layer || "Top",
      layerMode: o.layerMode || "all",
      refScale: o.refScale || 1,
      selected: o.selected ?? null,
      selectedIds: o.selectedIds ? new Set(o.selectedIds) : new Set(),
      history: o.history || [],
      future: o.future || [],
      undo: o.undo || null,
      autosave: o.autosave || null,
      undoState: null,
      autosaveState: null,
      split: null,
      tabState: o.tabState || {split: null},
      scope: createScope(),
      disposed: false,
      get name() { return this.project?.name || "Untitled"; },
      get folder() { return this.fileSession?.folder || null; },
      get imported() { return this.fileSession?.imported || null; },
      isNativeFolder() { return isNativeFolderSession(this.fileSession); },
      isNativeImport() { return isNativeImportSession(this.fileSession); },
      hasNativeBinding() { return this.isNativeFolder() || this.isNativeImport(); },
      isDirty() { return !!(this.folder ? this.folder.dirty : this.dirty); },
      needsForeignReview() { return foreignReviewNeeded(this.imported, this.isDirty()); },
      resetScope(detail) {
        this.scope.dispose(detail);
        this.scope = createScope();
        return this.scope;
      },
      onDispose(fn) {
        if (typeof fn !== "function") return () => {};
        if (this.disposed) { try { fn(this); } catch (e) { G.console?.error?.(e); } return () => {}; }
        finalizers.add(fn);
        return () => finalizers.delete(fn);
      },
      info(active = false) {
        const dirty = this.isDirty(), imp = this.imported;
        return {
          id: this.id,
          project: this.project,
          name: this.name,
          dirty,
          active: !!active,
          starter: !!this.starter,
          currentId: this.current,
          revision: this.revision,
          authoredRevision: this.authoredRevision,
          imported: !!imp,
          importedId: imp?.id || null,
          needsForeignReview: foreignReviewNeeded(imp, dirty),
          fileSession: this.fileSession,
          folderProject: this.folder
        };
      },
      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        const list = [...finalizers];
        finalizers.clear();
        for (const fn of list) { try { fn(this); } catch (e) { G.console?.error?.(e); } }
        this.scope.dispose();
        this.fileSession?.imported?.operation?.controller?.abort?.();
        this.undo?.dispose?.();
        this.autosave?.dispose?.();
        this.undo = null;
        this.autosave = null;
        this.undoState = null;
        this.autosaveState = null;
        this.split = null;
        this.defs = null;
        this.defsKey = null;
        this.history = [];
        this.future = [];
        this.selected = null;
        this.selectedIds.clear();
        this.documentViews?.clear?.();
        this.tabState = null;
        this.fileSession = {};
        this.project = null;
      }
    };
  }

  return Object.freeze({create, createScope, createCacheStore, isNativeFolderSession, isNativeImportSession});
})();
