"use strict";
// Single source of truth for one open project: scopes, WeakMap caches, epoch/draft/revision guards, commands, disposal.
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
globalThis.WaffleProjectSession = (() => {
  const G = globalThis, {draftState, sameDraft} = G.WaffleRevisionRecord;
  const translate = G.WaffleKernelHost.define({"project.untitled": "Untitled"});
  const untitledName = () => translate("project.untitled");
  const untitled = name => { const t = String(name ?? "").trim(); return !t || t === "Untitled" || t === untitledName(); };
  const cleanup = (fn, detail) => { try { fn(detail); } catch (e) { G.console?.error?.(e); } /* silent: best-effort-cleanup */ };
  function createScope() {
    const controller = typeof AbortController === "function" ? new AbortController() : null, disposers = new Set();
    let disposed = false;
    return {
      get disposed() { return disposed; },
      get signal() { return controller ? controller.signal : {aborted: disposed}; },
      add(fn) {
        if (typeof fn !== "function") return () => {};
        if (disposed) { cleanup(fn); return () => {}; }
        disposers.add(fn);
        return () => disposers.delete(fn);
      },
      dispose(detail) {
        if (disposed) return;
        disposed = true;
        if (controller && !controller.signal.aborted) cleanup(() => controller.abort());
        const list = [...disposers]; disposers.clear();
        for (let i = list.length - 1; i >= 0; i--) cleanup(list[i], detail);
      }
    };
  }
  function createCacheStore() {
    const store = new WeakMap(), isObj = p => p && typeof p === "object";
    return {
      get(project, key, create) {
        if (!isObj(project)) return create ? create() : undefined;
        let map = store.get(project);
        if (!map) { if (!create) return undefined; store.set(project, map = new Map()); }
        if (map.has(key)) return map.get(key);
        if (!create) return undefined;
        const value = create(project); map.set(key, value); return value;
      },
      has: (project, key) => !!(isObj(project) && store.get(project)?.has(key)),
      delete: (project, key) => !!(isObj(project) && store.get(project)?.delete(key)),
      clear(project) { if (isObj(project)) store.delete(project); }
    };
  }
  const foreignReviewNeeded = (imp, dirty) => !!(imp && (!imp.exported && imp.state !== "exported" && imp.state !== "export-preferred" || dirty));
  let epochs = 0;
  function hold(host, id = host.activeProjectId()) {
    const epoch = id != null ? host.session(id)?.projectEpoch : undefined;
    return () => { const s = epoch !== undefined && host.session(id); return s && s.projectEpoch === epoch ? s : null; };
  }
  function holdDraft(host, id = host.activeProjectId()) {
    const held = hold(host, id), draft = draftState(held()?.project);
    return () => { const owner = held(); return owner && sameDraft(draft, owner.project) ? owner : null; };
  }
  function find(sessions, target) {
    if (!target) return null;
    let match = null, ambiguous = false;
    for (const entry of sessions) {
      if (entry === target || entry.id === target || entry.project === target) return entry;
      if (entry.project?.id === target) { if (match) ambiguous = true; match = entry; }
    }
    return ambiguous ? null : match;
  }
  const authoredRevision = host => host.authoredRevision?.() ?? host.revision?.();
  function holdRevision(host, known) {
    const now = () => (known ? authoredRevision(host) : host.revision?.()), held = now();
    return () => now() === held;
  }
  const designMark = host => ({revision: host.revision?.(), authored: authoredRevision(host), settled: G.WaffleJournal?.settledVersion?.(host.project())});
  const sameDesign = (a, b) => a.revision === b.revision || a.settled != null && a.settled === b.settled && a.authored === b.authored;
  function capture(host, {revision = false, document = false, draft = true, object = true} = {}) {
    const id = host.activeProjectId?.(), project = host.project(), folder = host.folderProject?.(), working = draftState(project);
    const epoch = () => (host.projectEpoch ? host.projectEpoch() : host.session?.(id)?.projectEpoch);
    const generation = epoch(), stamp = revision && authoredRevision(host);
    const documentId = () => host.currentId?.() ?? host.doc?.()?.id, docId = document && documentId(), doc = document && host.doc?.();
    const exact = object || generation === undefined;
    return () => host.activeProjectId?.() === id && epoch() === generation &&
      (!exact || host.project() === project) && host.folderProject?.() === folder && (!draft || sameDraft(working, host.project())) &&
      (!revision || authoredRevision(host) === stamp) && (!document || (documentId() === docId && (!exact || host.doc?.() === doc)));
  }
  function exportCheck(isCurrent, {signal, settings} = {}) {
    return () => {
      if (signal?.aborted) throw Object.assign(Error("Cancelled."), {name: "AbortError"});
      if (settings?.() === false) throw Error("The output settings changed. Export again.");
      if (!isCurrent()) throw Object.assign(Error("The design changed. Export again."), {code: "stale_source"});
    };
  }
  async function attempt(host, run, say = e => host.info?.(e.message)) {
    const here = capture(host, {object: false});
    try { return await run(here); } catch (e) { if (here() && e?.name !== "AbortError") say(e); } // silent: cancelled
  }
  const holdValue = read => { const held = JSON.stringify(read()); return () => JSON.stringify(read()) === held; };
  const MEMBERS = {documents: {items: {}}, library: {}};
  function putBack(cur, saved, lists = MEMBERS) {
    const text = JSON.stringify, keys = Object.keys(saved);
    for (const k of Object.keys(cur)) if (!(k in saved) && cur[k] !== undefined) delete cur[k];
    for (const k of keys) {
      const now = cur[k], then = saved[k];
      if (lists[k] && Array.isArray(now) && Array.isArray(then)) {
        const held = new Map(now.map(e => [e?.id, e])), taken = new Set();
        const next = then.map((w, i) => {
          const e = now[i]?.id === w?.id ? now[i] : held.get(w?.id);
          if (!w || !e || e.id !== w.id || taken.has(e)) return w;
          taken.add(e);
          if (k !== "documents" && text(e) === text(w)) return e;
          return Object.isFrozen(e) ? w : putBack(e, w, lists[k]);
        });
        now.length = next.length;
        for (let i = 0; i < next.length; i++) if (now[i] !== next[i]) now[i] = next[i];
      } else if (text(now) !== text(then)) cur[k] = then;
    }
    if (Object.keys(cur).filter(k => k in saved).some((k, i) => k !== keys[i]))
      for (const k of keys) { const val = cur[k]; delete cur[k]; cur[k] = val; }
    return cur;
  }
  function mark(host) {
    let unmoved = capture(host, {revision: true});
    return {current: () => unmoved(), own(edit) {
      const held = unmoved(), before = authoredRevision(host), out = edit();
      if (held && authoredRevision(host) === before + 1) unmoved = capture(host, {revision: true});
      return out;
    }};
  }
  const inFront = host => { const held = holdDraft(host); return () => { const o = held(); return !!o && o.id === host.activeProjectId(); }; };
  function whenLeft(host, stop, isCurrent = inFront(host)) {
    const offs = ["replace", "change", "folder-owner"].map(ev => host.on(ev, () => { if (!isCurrent()) { end(); stop(); } }));
    function end() { for (const off of offs.splice(0)) off(); }
    return end;
  }
  function command(host, {live = false, document = true, edit = host.edit} = {}) {
    const isCurrent = live ? inFront(host) : capture(host, {document, object: false});
    const at = {project: host.project(), doc: host.doc(), defs: host.defs?.()};
    const now = () => {
      if (isCurrent()) {
        at.project = host.project();
        at.doc = live ? host.doc() : (at.project.documents?.find(d => d.id === at.doc?.id) || at.doc);
        at.defs = host.defs?.();
      }
      return at;
    };
    const whileCurrent = (fn, refused) => (...args) => (isCurrent() ? fn(...args) : (host.info?.("The project or document changed."), refused));
    const guarded = whileCurrent((...args) => edit.apply(host, args), false);
    return {
      get project() { return now().project; }, get doc() { return now().doc; }, get defs() { return now().defs; },
      info: host.info, lastInfo: host.lastInfo, isCurrent, whileCurrent, authoredRevision: () => authoredRevision(host), edit: guarded,
      editDocument: (doc, fields, fn) => guarded(fn, undefined, [{doc, items: [], fields}], {documents: [doc.id]})
    };
  }
  function create(project, currentId, o = {}) {
    const id = o.id || G.WaffleUUID.next(), finalizers = new Set();
    return {
      id, project, projectEpoch: ++epochs, newProjectEpoch() { this.projectEpoch = ++epochs; },
      current: currentId, starter: !!o.starter, dirty: !!o.dirty, revision: o.revision || 0, authoredRevision: o.authoredRevision || 0,
      fileSession: o.fileSession || {}, documentViews: o.documentViews || new Map(),
      defs: o.defs || null, defsKey: o.defsKey || null, defsOuter: o.defsOuter ?? undefined,
      hidden: o.hidden || new Set(), layer: o.layer || "Top", layerMode: o.layerMode || "all", refScale: o.refScale || 1,
      selected: o.selected ?? null, selectedIds: o.selectedIds ? new Set(o.selectedIds) : new Set(),
      history: o.history || [], future: o.future || [], undo: o.undo || null, autosave: o.autosave || null,
      split: null, tabState: o.tabState || {split: null}, scope: createScope(), disposed: false,
      get name() { return this.project?.name || untitledName(); },
      get folder() { return this.fileSession?.folder || null; },
      get imported() { return this.fileSession?.imported || null; },
      isNativeFolder() { return !!(this.fileSession?.folder && this.fileSession.nativeHost); },
      isNativeImport() { return !!(this.fileSession?.imported && G.WaffleHost); },
      hasNativeBinding() { return this.isNativeFolder() || this.isNativeImport(); },
      isDirty() { return !!(this.folder ? this.folder.dirty : this.dirty); },
      needsForeignReview() { return foreignReviewNeeded(this.imported, this.isDirty()); },
      resetScope(detail) { this.scope.dispose(detail); return (this.scope = createScope()); },
      onDispose(fn) {
        if (typeof fn !== "function") return () => {};
        if (this.disposed) { cleanup(fn, this); return () => {}; }
        finalizers.add(fn); return () => finalizers.delete(fn);
      },
      info(active = false) {
        const dirty = this.isDirty(), imp = this.imported;
        return {id: this.id, project: this.project, name: this.name, dirty, active: !!active, starter: !!this.starter,
          currentId: this.current, revision: this.revision, authoredRevision: this.authoredRevision, imported: !!imp,
          importedId: imp?.id || null, needsForeignReview: foreignReviewNeeded(imp, dirty), fileSession: this.fileSession, folderProject: this.folder};
      },
      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        const list = [...finalizers]; finalizers.clear();
        for (const fn of list) cleanup(fn, this);
        this.scope.dispose(); this.fileSession?.imported?.operation?.controller?.abort?.();
        this.undo?.dispose?.(); this.autosave?.dispose?.();
        this.undo = this.autosave = this.split = this.defs = this.defsKey = this.selected = this.tabState = this.project = null;
        this.defsOuter = undefined; this.history = []; this.future = [];
        this.selectedIds.clear(); this.documentViews?.clear?.(); this.fileSession = {};
      }
    };
  }
  return Object.freeze({create, find, hold, holdDraft, capture, mark, command, whenLeft, authoredRevision, holdRevision,
    exportCheck, attempt, holdValue, putBack, designMark, sameDesign, createScope, createCacheStore, untitledName, untitled});
})();
