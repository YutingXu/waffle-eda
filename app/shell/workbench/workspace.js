"use strict";
// WaffleWorkspace: multi-project session registry, WeakMap cache store, abortable
// ProjectScope rotation, native-close promise tracking, and parked-project flushing.
// Pure controller (no DOM dependency) so workbench lifecycle can be unit-tested in Node.
globalThis.WaffleWorkspace = (() => {
  const G = globalThis;

  function create(initialSession, o = {}) {
    const PS = o.ProjectSession || G.WaffleProjectSession;
    const caches = PS.createCacheStore();
    const scopeListeners = new Set();
    const list = [];
    let active = null, liveScope = null, pendingNativeClose = Promise.resolve();

    if (initialSession) {
      list.push(initialSession);
      active = initialSession;
      liveScope = initialSession.scope;
    }

    function find(target) {
      if (!target) return null;
      return list.find(e => e === target || e.id === target || e.project === target)
        || list.find(e => e.project?.id === target) || null;
    }
    function hasNativeFolder() { return list.some(e => e.isNativeFolder()); }
    function hasOtherNativeFolder(exclude = active) { return list.some(e => e !== exclude && e.isNativeFolder()); }
    function hasNativeBindings() { return list.some(e => e.hasNativeBinding()); }
    function hasOtherNativeBindings(exclude = active) { return list.some(e => e !== exclude && e.hasNativeBinding()); }
    function entryDirty(e, activeDirty) { return e === active && activeDirty !== undefined ? !!activeDirty : e.isDirty(); }
    function hasAnyDirty(activeDirty) { return list.some(e => entryDirty(e, activeDirty)); }
    function firstReviewImportId() {
      for (const e of list) if (e.needsForeignReview()) return e.imported.id;
      return null;
    }

    function rotateScope(detail) {
      const prev = liveScope;
      liveScope = active?.resetScope?.(detail) || PS.createScope();
      if (prev && prev !== liveScope) prev.dispose(detail);
      for (const fn of scopeListeners) try { fn(liveScope, active); } catch (e) { G.console?.error?.(e); }
      return liveScope;
    }
    function onProjectScope(fn) {
      if (typeof fn !== "function") return () => {};
      scopeListeners.add(fn);
      if (liveScope) try { fn(liveScope, active); } catch (e) { G.console?.error?.(e); }
      return () => scopeListeners.delete(fn);
    }

    function trackNativeClose(hadNative, closing, onClear = () => G.WaffleHost?.clearProjectPath?.()) {
      if (!hadNative) return closing;
      const clear = () => { if (!hasNativeBindings()) onClear(); };
      if (!closing?.then) { clear(); return closing; }
      const settled = closing.then(clear, clear);
      pendingNativeClose = pendingNativeClose.then(() => settled, () => settled);
      return settled;
    }

    function pushSession(session) {
      list.push(session);
      active = session;
      return session;
    }
    function setActive(session) { active = session; return active; }
    function removeSession(session) {
      const idx = list.indexOf(session);
      if (idx < 0) return -1;
      list.splice(idx, 1);
      if (active === session) active = null;
      return idx;
    }
    function adjacentFor(session) {
      const idx = list.indexOf(session);
      if (idx < 0 || list.length < 2) return null;
      return list[idx + 1] || list[idx - 1] || null;
    }
    function cycleTarget(step) {
      if (list.length < 2) return null;
      const idx = list.indexOf(active);
      if (idx < 0) return null;
      return list[((idx + step) % list.length + list.length) % list.length];
    }
    function disposeSession(session) {
      if (!session) return;
      caches.clear(session.project);
      session.dispose();
    }
    function clearProjectCacheIfUnused(project) {
      if (project && !list.some(e => e.project === project)) caches.clear(project);
    }

    function explorerProjects(refsOf, activeDirty) {
      return list.map(e => ({
        id: e.id,
        project: e.project,
        name: e.name,
        dirty: entryDirty(e, activeDirty),
        active: e === active,
        starter: !!e.starter,
        currentId: e.current,
        revision: e.revision,
        refs: e.fileSession?.folder && refsOf ? refsOf(e.fileSession.folder) : null
      }));
    }

    // info: the editor's status line, which reports a failed write of a parked project by its name, as a failed
    // write of the project in front is reported.
    function flushParked(reason = "exit", activeDirty, info) {
      for (const e of list) {
        if (e === active) continue;
        const failed = error => info(e.name + ": " + (error?.message || error));
        if (e.fileSession?.folder && entryDirty(e, activeDirty)) e.fileSession.folder.flushDrafts?.()?.catch?.(failed);
        else if (e.fileSession?.imported) {
          const entries = G.WaffleImportReports?.retainedForSession?.(e.fileSession)
            || (e.fileSession.imported.entry ? [e.fileSession.imported.entry] : []);
          G.WaffleForeignDrafts?.flushParked?.(e.fileSession.imported, e.project, e.revision, entries, entryDirty(e, activeDirty))?.catch?.(failed);
        } else if (e.autosave?.hadPending && entryDirty(e, activeDirty) && !e.starter) {
          G.WaffleAutosave?.flushSession?.(e.project, e.autosave, {dirty: true, revision: e.revision, reason})?.catch?.(failed);
        }
      }
    }

    return {
      list,
      sessions: () => list.slice(),
      count: () => list.length,
      active: () => active,
      setActive,
      find,
      has: s => list.includes(s),
      hasNativeFolder,
      hasOtherNativeFolder,
      hasNativeBindings,
      hasOtherNativeBindings,
      entryDirty,
      hasAnyDirty,
      firstReviewImportId,
      explorerProjects,
      projectCache: (project, key, factory) => caches.get(project, key, factory),
      clearProjectCacheIfUnused,
      onProjectScope,
      rotateScope,
      trackNativeClose,
      awaitNativeClose: () => pendingNativeClose.catch(() => {}),
      pushSession,
      removeSession,
      adjacentFor,
      cycleTarget,
      disposeSession,
      flushParked
    };
  }

  return Object.freeze({create});
})();
