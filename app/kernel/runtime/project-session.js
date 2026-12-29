"use strict";
// ProjectSession, ProjectScope and WeakMap-backed ProjectCache:
// The single source of truth for one open project inside a workbench window.
// Every per-project resource (model, active document, selection, camera views,
// split layout, tab state, undo/autosave controllers, file/folder session,
// active-view scope rotated on replace, and close-time onDispose finalizers)
// belongs to a ProjectSession and is released cleanly on dispose().
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
globalThis.WaffleProjectSession = (() => {
  const G = globalThis, {draftState, sameDraft} = G.WaffleRevisionRecord;

  // The name a new project has until the user names it (the starter, New Project, Close Project), in the
  // app's language. untitled(name) is the one test for "still has the default name": a blank name, the
  // English default or the active language's.
  const translate = G.WaffleKernelHost.define({"project.untitled": "Untitled"});
  function untitledName() {
    return translate("project.untitled");
  }
  function untitled(name) {
    const text = String(name ?? "").trim();
    return !text || text === "Untitled" || text === untitledName();
  }

  // A broken finalizer must not prevent the remaining resources from closing.
  function cleanup(fn, detail) {
    try { fn(detail); }
    catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup
  }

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
        if (disposed) { cleanup(fn); return () => {}; }
        disposers.add(fn);
        return () => disposers.delete(fn);
      },
      dispose(detail) {
        if (disposed) return;
        disposed = true;
        if (controller && !controller.signal.aborted) cleanup(() => controller.abort());
        const list = [...disposers];
        disposers.clear();
        for (let i = list.length - 1; i >= 0; i--) {
          cleanup(list[i], detail);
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

  // projectEpoch: which project a session holds. Another project taking its place (Open into it, Close Project's
  // empty workspace) gives it a new value (newProjectEpoch), and the editor's undo states keep the value of the
  // project they hold, so an undo or redo that brings a project back brings its value back. The same project under
  // a new object (undo, redo, Add Existing, a workspace window's mirror refresh) keeps it.
  let epochs = 0;
  // What a command that waits on the person (a menu, a file chooser, a name dialog) holds of the project it was
  // asked for: hold(host, id)() is that project's session while it is open and no other project has taken its
  // place, else null. The session's project is the project as it is now.
  function hold(host, id = host.activeProjectId()) {
    const epoch = id != null ? host.session(id)?.projectEpoch : undefined;
    return () => {
      const session = epoch !== undefined && host.session(id);
      return session && session.projectEpoch === epoch ? session : null;
    };
  }

  // A draft switch can reuse both the project and its document objects.
  function holdDraft(host, id = host.activeProjectId()) {
    const held = hold(host, id), draft = draftState(held()?.project);
    return () => {
      const owner = held();
      return owner && sameDraft(draft, owner.project) ? owner : null;
    };
  }

  // A copied project can be open in several sessions. Only the window's
  // session ID or the exact object can disambiguate those copies.
  function find(sessions, target) {
    if (!target) return null;
    let match = null, ambiguous = false;
    for (const entry of sessions) {
      if (entry === target || entry.id === target || entry.project === target) return entry;
      if (entry.project?.id === target) {
        if (match) ambiguous = true;
        match = entry;
      }
    }
    return ambiguous ? null : match;
  }

  // A derived copper pour advances the render revision without changing the design.
  // Standalone hosts with a single revision counter use it for both.
  const authoredRevision = host => host.authoredRevision?.() ?? host.revision?.();
  // Whether the design a result was computed from is still the one there, for work that reads no poured copper.
  // known: its caller compares the versions of what it reads, so only the authored revision counts. Without them
  // nothing shows that a moved revision was copper alone, and it counts whole.
  function holdRevision(host, known) {
    const now = () => known ? authoredRevision(host) : host.revision?.(), held = now();
    return () => now() === held;
  }
  // The same between two moments, by the journal (settledVersion), for work that holds or mirrors the whole design.
  const designMark = host => ({revision: host.revision?.(), authored: authoredRevision(host), settled: G.WaffleJournal?.settledVersion?.(host.project())});
  const sameDesign = (a, b) => a.revision === b.revision || a.settled != null && a.settled === b.settled && a.authored === b.authored;

  // Unlike hold(), a result computed from an object cannot be applied to its
  // replacement, even if undo restored the same project or edit counter.
  // object: false is for work that reads the project again when it applies: like holdDraft(), it follows the
  // project, and its document, to a new object (Undo, a workspace window's refresh). A host without epochs has only
  // the object.
  function capture(host, {revision = false, document = false, draft = true, object = true} = {}) {
    const id = host.activeProjectId?.(), project = host.project(), folder = host.folderProject?.();
    const working = draftState(project);
    const epoch = () => host.projectEpoch ? host.projectEpoch() : host.session?.(id)?.projectEpoch;
    const generation = epoch(), stamp = revision && authoredRevision(host);
    const documentId = () => host.currentId?.() ?? host.doc?.()?.id, docId = document && documentId(), doc = document && host.doc?.();
    const exact = object || generation === undefined;
    return () => host.activeProjectId?.() === id && epoch() === generation &&
      (!exact || host.project() === project) && host.folderProject?.() === folder && (!draft || sameDraft(working, host.project())) &&
      (!revision || authoredRevision(host) === stamp) && (!document || (documentId() === docId && (!exact || host.doc?.() === doc)));
  }

  // An export writes the design it began with, or nothing. The returned check runs after each wait, last before the
  // file is written, and throws the sentence for the export's status line. isCurrent: the design is still that one;
  // settings: so are the choices it was made with. A stopped export (signal) is an AbortError, which says nothing.
  function exportCheck(isCurrent, {signal, settings} = {}) {
    return () => {
      if (signal?.aborted) throw Object.assign(Error("Cancelled."), {name: "AbortError"});
      if (settings?.() === false) throw Error("The output settings changed. Export again.");
      if (!isCurrent()) throw Object.assign(Error("The design changed. Export again."), {code: "stale_source"});
    };
  }

  // A command that waits, such as an export: run(here) does the work, and say(error) tells why it failed. Nothing is
  // said of a cancelled one, or once its project or draft is no longer in front (here): the message line is another's.
  async function attempt(host, run, say = e => host.info?.(e.message)) {
    const here = capture(host, {object: false});
    try { return await run(here); }
    catch (e) { if (here() && e?.name !== "AbortError") say(e); } // silent: cancelled
  }

  // Whether what an editor replaces as a whole is still what it was opened on: read() gives it from the project as it
  // is now. A command's edit lands on that project, so an editor that writes back all it read asks this first.
  function holdValue(read) {
    const held = JSON.stringify(read());
    return () => JSON.stringify(read()) === held;
  }

  // The lists of a project whose members stay the same objects when it is put back.
  const MEMBERS = {documents: {items: {}}, library: {}};
  // Puts a live project back to what it was, a project parsed from its text. Whoever holds the project, a document, an
  // item or a definition still holds the open one, as after the undo store's way back. Any other field that differs gets
  // the earlier value, never its contents written into the present one: an edit's plan or a second item can hold that,
  // and caches know it by its identity.
  function putBack(live, was, lists = MEMBERS) {
    const text = JSON.stringify, keys = Object.keys(was);
    for (const k of Object.keys(live)) if (!(k in was) && live[k] !== undefined) delete live[k];
    for (const k of keys) {
      const now = live[k], then = was[k];
      if (lists[k] && Array.isArray(now) && Array.isArray(then)) {
        const held = new Map(now.map(e => [e?.id, e])), taken = new Set();
        const next = then.map((w, i) => {
          const e = now[i]?.id === w?.id ? now[i] : held.get(w?.id);   // (where it stands first: an id can be used twice)
          if (!w || !e || e.id !== w.id || taken.has(e)) return w;
          taken.add(e);
          if (k !== "documents" && text(e) === text(w)) return e;   // (a document is compared field by field)
          return Object.isFrozen(e) ? w : putBack(e, w, lists[k]);
        });
        now.length = next.length;
        for (let i = 0; i < next.length; i++) if (now[i] !== next[i]) now[i] = next[i];
      } else if (text(now) !== text(then)) live[k] = then;
    }
    // The keys in the order they had: the text of a project is compared.
    if (Object.keys(live).filter(k => k in was).some((k, i) => k !== keys[i])) for (const k of keys) { const v = live[k]; delete live[k]; live[k] = v; }
    return live;
  }

  // The design as a run began with it: current() until anything else edits it. own(edit): an edit that the run itself
  // makes moves the mark along, unless another came before it, or during it (what hears an edit can make one).
  function mark(host) {
    let unmoved = capture(host, {revision: true});
    return {current: () => unmoved(), own(edit) {
      const held = unmoved(), before = authoredRevision(host), out = edit();
      if (held && authoredRevision(host) === before + 1) unmoved = capture(host, {revision: true});
      return out;
    }};
  }

  // Whether the project and draft in front now are in front still, through edits and Undo.
  function inFront(host) {
    const held = holdDraft(host);
    return () => {
      const owner = held();
      return !!owner && owner.id === host.activeProjectId();
    };
  }

  // Runs stop once, as soon as isCurrent() is false: by default when the project or draft in front now is left.
  // The events are every way that happens: another project (replace), a draft opened by an edit or Undo (change)
  // or by another window of the folder (folder-owner). Returns the function that ends the wait.
  function whenLeft(host, stop, isCurrent = inFront(host)) {
    const offs = ["replace", "change", "folder-owner"].map(event => host.on(event, () => {
      if (isCurrent()) return;
      end();
      stop();
    }));
    function end() { for (const off of offs.splice(0)) off(); }
    return end;
  }

  // What a command or its dialog holds, across lazy loads and edits: the project and draft, and with `document` the tab
  // it was asked from, all by id. The same project can come back as new objects while a dialog is open (a workspace
  // window's refresh after each edit in any window), so project, doc and defs are those of now: read them from the
  // command where they are used, and keep ids of what is in them. Once it is no longer current they stay the last ones
  // it had. Extend a command with Object.assign: a spread copy would keep the objects of that moment.
  // live follows the person to another tab of the project.
  // whileCurrent(fn, refused) is fn while the command is current; afterwards it changes nothing, says why and returns
  // `refused`. edit is guarded so: a refused edit returns false, as a locked or read-only one does.
  // editDocument(doc, fields, fn) edits those fields of one document, whichever tab is in front, under its own locks.
  function command(host, {live = false, document = true, edit = host.edit} = {}) {
    const isCurrent = live ? inFront(host) : capture(host, {document, object: false}), at = {project: host.project(), doc: host.doc(), defs: host.defs?.()};
    const now = () => {
      if (isCurrent()) {
        at.project = host.project();
        at.doc = live ? host.doc() : (at.project.documents?.find(d => d.id === at.doc?.id) || at.doc);
        at.defs = host.defs?.();
      }
      return at;
    };
    const whileCurrent = (fn, refused) => (...args) => {
      if (isCurrent()) return fn(...args);
      host.info?.("The project or document changed.");
      return refused;
    };
    const guarded = whileCurrent((...args) => edit.apply(host, args), false);
    return {get project() { return now().project; }, get doc() { return now().doc; }, get defs() { return now().defs; },
      info: host.info, lastInfo: host.lastInfo, isCurrent, whileCurrent,
      authoredRevision: () => authoredRevision(host),
      edit: guarded,
      editDocument: (doc, fields, fn) => guarded(fn, undefined, [{doc, items: [], fields}], {documents: [doc.id]})};
  }

  function create(project, currentId, o = {}) {
    // The open project's key in this window (explorer rows, activateProject); not saved and not shared.
    const id = o.id || G.WaffleUUID.next();
    const finalizers = new Set();
    return {
      id,
      project,
      projectEpoch: ++epochs,
      newProjectEpoch() { this.projectEpoch = ++epochs; },
      current: currentId,
      starter: !!o.starter,
      dirty: !!o.dirty,
      revision: o.revision || 0,
      authoredRevision: o.authoredRevision || 0,
      fileSession: o.fileSession || {},
      documentViews: o.documentViews || new Map(),
      defs: o.defs || null,
      defsKey: o.defsKey || null,
      defsOuter: o.defsOuter ?? undefined,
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
      split: null,
      tabState: o.tabState || {split: null},
      scope: createScope(),
      disposed: false,
      get name() { return this.project?.name || untitledName(); },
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
        if (this.disposed) { cleanup(fn, this); return () => {}; }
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
        for (const fn of list) cleanup(fn, this);
        this.scope.dispose();
        this.fileSession?.imported?.operation?.controller?.abort?.();
        this.undo?.dispose?.();
        this.autosave?.dispose?.();
        this.undo = null;
        this.autosave = null;
        this.split = null;
        this.defs = null;
        this.defsKey = null;
        this.defsOuter = undefined;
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

  return Object.freeze({create, find, hold, holdDraft, capture, mark, command, whenLeft, authoredRevision, holdRevision, exportCheck, attempt, holdValue, putBack, designMark, sameDesign, createScope, createCacheStore, untitledName, untitled});
})();
