"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// The editor adapts the existing undo journal to owner updates. This is loaded only by a folder
// open, a folder conversion, or first save. Ordinary design and drawing code stays in the editor.
globalThis.WaffleFolderProjectUI = (() => {
  const t = WaffleI18n.define({
    "import_save.folder.changed_before_open": "The design changed before opening the saved folder.",
    "import_save.folder.prepare": "Preparing the new project folder…",
    "import_save.folder.changed_before_save": "The design changed during preparation. Save again to include those edits.",
    "import_save.folder.saved_snapshot": "Saved a project snapshot. Newer changes remain open.",
    "import_save.folder.saved": "Saved Waffle project {name}",
    "import_save.folder.reading": "Reading every document and definition…"
  });
  const clone = value => JSON.parse(JSON.stringify(value));
  // A field as clone(object) would copy it (undefined where JSON leaves the field out), and an object's fields as
  // field(key, value) gives them, in their order.
  const jsonField = value => { const s = JSON.stringify(value); return s === undefined ? undefined : JSON.parse(s); };
  const fields = (object, field) => {
    const out = {};
    for (const k of Object.keys(object)) { const v = field(k, object[k]); if (v !== undefined) out[k] = v; }
    return out;
  };
  const label = error => error?.message || String(error);
  const explorers = new WeakMap();
  const conflicts = new Map();
  const recoveryFiles = new WeakMap();
  const atomicWork = new WeakSet();
  function atomicEdit(session,apply) {
    if (atomicWork.has(session)) return apply();
    atomicWork.add(session);
    try {return apply();}
    finally {atomicWork.delete(session);}
  }
  // Poured regions are replaced, never edited in place (polygon-pour.js; journal.js shares them the same
  // way), so document snapshots hold the board's regions by reference: a JSON copy would keep a second copy of all
  // poured copper and join every region's copper as text. The message to the worker copies them when sent.
  const cloneDoc = (doc, omitItems) => fields(doc, (k, v) => omitItems && k === "items" ? undefined :
    k === "pcbDrawing" && Array.isArray(v?.pours) ? fields(v, (j, x) => j === "pours" ? x.slice() : jsonField(x)) : jsonField(v));
  function ownerChanges(records, dir, project) {
    const out = new Map();
    const get = (id, kind) => {
      if (!out.has(id)) out.set(id, {id, kind, put: new Map(), remove: new Set(), tableCells: new Map()});
      return out.get(id);
    };
    const add = (change, id, next, tableEdit) => {
      if (tableEdit?.id===id && !change.put.has(id) && !change.remove.has(id)) change.tableCells.set(id,tableEdit);
      else change.tableCells.delete(id);
      if (next == null) { change.put.delete(id); change.remove.add(id); }
      else { change.remove.delete(id); change.put.set(id, next); }
    };
    function settings(change, doc) {
      // Owner settings do not carry its placed objects. The worker retains their saved rows.
      change.settings = cloneDoc(doc, true);
      change.name = doc.name;
    }
    // Whether entries came into a list anywhere but at its end, or moved in it: a save writes their place then.
    const between = (n, removed, inserted) => inserted.some(([i, entry]) => i < n.refs.length - inserted.length || removed.some(([, old]) => old?.id === entry?.id));
    // Definitions and layout blocks: each is a file of its own, written whole. entries: [index, object, its text].
    function members(kind, removed, inserted, moved) {
      for (const [, entry] of removed) if (entry?.id) get(entry.id, kind).deleted = true;
      for (const [, entry, text] of inserted) if (entry?.id) {
        const owner = JSON.parse(text);
        Object.assign(get(entry.id, kind), {owner, name: owner.name, deleted: false, ...(moved && {moved})});
      }
    }
    const memberKinds = {library: "library", layoutBlocks: "block"};
    function step(r) {
      const n = r.node, doc = n?.doc?.ref;
      if (!n || r.t === "r") return;
      const [removed, inserted] = r.t !== "s" ? [] : dir > 0 ? [r.removed, r.inserted] : [r.inserted, r.removed], moved = !!inserted && between(n, removed, inserted);
      if (n.t === "l" && r.t === "s") {
        for (const [, d] of removed) if (d?.id) get(d.id, d.kind).deleted = true;
        for (const [, d] of inserted) if (d?.id) Object.assign(get(d.id, d.kind), {deleted: false, owner: cloneDoc(d, false), name: d.name, ...(moved && {moved})});
        return;
      }
      if (doc) {
        const change = get(doc.id, doc.kind);
        if (n.path === "items" && r.t === "e") {
          const store=globalThis.WaffleJournal,proof=store?.tableCellEdit?.(r,dir);
          const next=store?.tableItemSnapshot?.(r,dir)??(dir>0?r.after:r.before);
          add(change,r.ref.id,next,proof);
        } else if (n.path === "items" && r.t === "s") {
          if (moved) change.placed = true;
          for (const [, item] of removed) if (item?.id) add(change, item.id, null);
          for(const [,item,saved] of inserted)if(item?.id){
            const next=globalThis.WaffleJournal?.tableItemSnapshot?.(saved)??saved;
            add(change,item.id,next);
          }
        } else if (n.path === "" && r.t === "k" && r.key === "items") {
          // An operation that replaced its entire Items owner is explicitly a bulk rewrite.
          const before = dir > 0 ? r.before : r.after, after = dir > 0 ? r.after : r.before;
          for (const item of before?.refs || []) if (item?.id) add(change, item.id, null);
          for (const item of after?.refs || []) if (item?.id) add(change, item.id, clone(item));
          change.placed = true;
        } else settings(change, doc);
        return;
      }
      const kind = memberKinds[n.path];
      if (kind) {
        if (r.t === "e") members(kind, [], [[0, r.ref, dir > 0 ? r.after : r.before]]);
        else if (r.t === "s") members(kind, removed, inserted, moved);
      } else if (n.path === "" && r.t === "k" && memberKinds[r.key]) {
        // The list itself came, went or was replaced.
        const [before, after] = (dir > 0 ? [r.before, r.after] : [r.after, r.before]).map(list => (list?.refs || []).map((entry, i) => [i, entry, JSON.stringify(entry)]));
        members(memberKinds[r.key], before, after, before.length > 0);
      } else if (!(n.path === "" && r.t === "k" && ["blobs", "documents"].includes(r.key))) {
        get(project.id, "project").settings = globalThis.WaffleFolderProject.projectSettings(project);
      }
    }
    if (dir > 0) for (const row of records) step(row);
    else for (let i = records.length - 1; i >= 0; i--) step(records[i]);
    return [...out.values()].map(({put,remove,tableCells,...r}) => {
      const edits=[],items=[];
      for(const [id,item] of put){
        if(tableCells.has(id))edits.push({...tableCells.get(id),index:items.length});
        items.push(item);
      }
      return {...r,put:items,remove:[...remove],...(edits.length?{tableCells:edits}:{})};
    });
  }
  function bindingChangesOwner(records, changes) {
    if (changes.length < 2 || !changes.some(change => change.kind === "project")) return false;
    const owners = new Set(changes.map(change => change.id));
    const targetsOwner = text => {
      const target = JSON.parse(text)?.target;
      return (target?.scope === "document" || target?.scope === "item") && owners.has(target.documentId);
    };
    // The journal stores both sides of an edit, including a binding removed by
    // a cell replacement or restored by Undo. Use those snapshots for either direction.
    return records.some(r => {
      const n = r.node;
      if (!n || n.doc) return false;
      if (n.path === "" && r.t === "k" && r.key === "numericExpressions")
        return r.before?.vals?.some(targetsOwner) || r.after?.vals?.some(targetsOwner);
      if (n.path !== "numericExpressions") return false;
      if (r.t === "e") return targetsOwner(r.before) || targetsOwner(r.after);
      const touches = entries => entries.some(([, , text]) => targetsOwner(text));
      return r.t === "s" && (touches(r.removed) || touches(r.inserted));
    });
  }
  // The declaration of an edit that rewrites one owner: a document with all its objects and fields, or a library entry.
  const whole = owner => owner?.items ? [{doc:owner, items:owner.items, fields:true}] : [{library:owner ? [owner] : true}];
  function mergeImported(session,next,host) {
    const project = session.project;
    return atomicEdit(session,() => host.edit(() => {
      for (const [key,value] of Object.entries(next)) {
        if (key === "documents" || key === "library") {
          const previous = project[key], byId = new Map(previous.map(row => [row.id,row]));
          project[key] = value.map(row => {
            const prior = byId.get(row.id);
            if (!prior) return row;
            return JSON.stringify(prior) === JSON.stringify(row) ? prior : globalThis.WaffleFolderProject.update(prior,row);
          });
        } else if (JSON.stringify(project[key]) !== JSON.stringify(value)) project[key] = value;
      }
    },"Add imported design",host.touchedAll));
  }
  function installDraft(project,bundle,separate) {
    if (bundle.header.settings) {
      // A draft keeps only the frozen revisions' chunks no saved pack holds: they join the store the folder read.
      const structural = new Set(["documents","library","blobs","layoutBlocks","revisionStore","revisionsUnavailable","revisionAssets"]);
      const next = bundle.header.settings.value;
      for (const k of Object.keys(project)) if (!structural.has(k) && !(k in next)) delete project[k];
      for (const [k,v] of Object.entries(next)) if (!structural.has(k)) project[k] = v;
      if (next.revisionStore) project.revisionStore = {...project.revisionStore,...next.revisionStore};
    }
    const {listOf,arrange,update} = globalThis.WaffleFolderProject, list = kind => listOf(project,kind);
    // A draft of an earlier Waffle has the layout blocks in its settings, those deleted in it unnamed. Rows apply over it.
    for (const block of bundle.header.settings?.value.layoutBlocks || []) {
      const held = list("block").find(b => b.id === block.id);
      if (held) update(held,clone(block)); else list("block").push(clone(block));
    }
    // Files the folder does not have are held as this window's own are, for the next save to write.
    for (const {path,assetRef,data} of bundle.originals) if (path) (project.revisionAssets ||= {})[path] = {mediaType:assetRef.mediaType,data};
    for (const row of bundle.rows) {
      const rows = list(row.kind), i = rows.findIndex(d => d.id === row.id);
      if (row.deleted) { if (i >= 0) rows.splice(i,1); continue; }
      const next = row.owner;
      for (const item of next.items || []) if (item.kind === "image" && item.asset) {
        // (An older draft kept an image that was in memory only as its document's.)
        const a = bundle.originals.find(a => !a.path && a.ownerId === row.id && a.assetRef.sha256 === item.asset.sha256);
        if (!a || a.proof) continue;
        item.src = "data:"+a.assetRef.mediaType+";base64,"+a.data;
        delete item.asset;
      }
      if (i < 0) rows.push(next); else update(rows[i],next);
    }
    for (const ids of bundle.header.lists || []) for (const kind of ["document","library","block"]) arrange(list(kind),ids);
    if (separate) project.name += " (Recovered copy)";
  }
  // A recovery never stops at the board revisions: the folder's saved revisions stay, and one the draft names whose
  // frozen copy is gone is left out with a note (revision-store.js recover). Returns the notes.
  function recoverRevisions(R,project,saved,copy,open) {
    const {left = [],reverted = [],reopened} = project.revisions || saved.length ? R.recover(project,saved,copy,open) : {};
    return [...(left.length ? ["Recovered without Rev " + left.join(", Rev ") + ": " + (left.length === 1 ? "its" : "their") +
      " frozen copy is no longer in the folder or the draft."] : []),
      ...reverted.map(letter => "Rev " + letter + " is the folder's draft again: its frozen copy here could not be read."),
      ...(reopened ? ["Rev " + reopened + " is a draft again: its frozen copy could not be read."] : [])];
  }
  // The folder's open draft as its own documents have it, when a private draft has it parked and its frozen copy is gone.
  // (One without an ID, or a design under no revision, got its ID when it was parked: it is told by what it was started from.)
  async function parkedOpen(R,session,saved,{revisions = [],revisionStore} = {}) {
    const {project} = session, {id,from,fromId,status = "draft"} = WaffleRevisionRecord.working(project) || {};
    const parked = status === "draft" && revisions.find(r => id ? r.id === id : r.from === from && r.fromId === fromId && !saved.some(s => s.id === r.id));
    if (!parked || R.backedRevisions({...project.revisionStore,...revisionStore})(parked)) return;
    await session.requireClosure({purpose:"release"});
    return {id:parked.id,files:await session.designFiles()};
  }
  async function restoreDraft(ctx,{bundle,separate,session,copy}) {
    if (ctx.session() !== session) return false;
    const host = ctx.host();
    const current = WaffleProjectSession.capture(host,{revision:true});
    const needsRevisions = (separate ? copy.project : session.project).revisions || bundle.header.settings?.value?.revisions;
    const R = needsRevisions && (globalThis.WaffleRevisionStore || await WaffleLazy.need("WaffleRevisionStore"));
    if (ctx.session() !== session) return false;
    const say = notes => { if (notes.length) host.info?.(notes.join(" ") + " The other changes are recovered."); };
    if (!separate) {
      if (needsRevisions) await session.revisionStore();
      const saved = session.savedRevisions?.() ?? [], open = R && await parkedOpen(R,session,saved,bundle.header.settings?.value);
      if (ctx.session() !== session || !current() || WaffleRevisionRecord.locked(session.project)) return false;
      // (The draft can hold a release.)
      // Undo takes the draft's work out again, and Redo puts it back (folder-drafts.js: what this window's own draft holds).
      const rows = bundle.rows.filter(row => !row.deleted && row.kind !== "block"), owners = kind => rows.filter(row => (row.kind === "library") === kind).map(row => row.owner);
      await WaffleLazy.forContent(session.project,{documents:owners(false),library:owners(true)});
      if (ctx.session() !== session || !current()) return false;
      let installed = false, record, applied = true;
      (session.restoredDrafts ||= []).push((records,dir) => {
        if (installed) record ??= records.at(-1);
        if (record && records.includes(record)) applied = dir > 0;
      });
      bundle.applied = () => applied;
      return WaffleRevisionRecord.allow(() => atomicEdit(session,() => host.edit(Waffle.locks.declared("restored",() => {
        installDraft(session.project,bundle,false);
        installed = true;
        say(recoverRevisions(R,session.project,saved,undefined,open));
      }),"Restore private draft",host.touchedAll)),session.project) !== false;
    }
    // The folder remains the source of the saved version. This copy has no file target until its
    // owner selects one. It holds the files it needs itself (folder-project.js separateDraft).
    const {project,savedRevisions,left = []} = copy;
    const disk = project.revision;
    installDraft(project,bundle,true);
    const notes = recoverRevisions(R,project,savedRevisions ?? [],{disk,workingId:bundle.header.workingId,own:bundle.header.settings?.own});
    for (const doc of project.documents) for (const item of doc.items || []) if (item.kind === "image" && item.asset) {
      const held = project.revisionAssets?.["assets/"+item.asset.sha256];
      if (held) item.src = "data:"+item.asset.mediaType+";base64,"+held.data;
    }
    if (left.length) notes.push("The folder no longer has what these use: " + [...new Set(left)].join(", ") + ".");
    say(notes);
    if (!await host.replaceProject(project,{copy:true,current:() => ctx.session() === session})) return false;
    if (host.project() === project) host.markUnsaved();
    return null;
  }
  // True: a draft was offered.
  async function offerDrafts(session,ctx) {
    // Listed again after each answer: a draft that a discarded or damaged one had taken in is offered then.
    for (const asked = new Set();;) {
      const offers = await session.listDrafts(), offer = offers.find(o => !asked.has(o.head.writer));
      if (!offer || ctx.session() !== session) return asked.size > 0;
      asked.add(offer.head.writer);
      const changed = offer.state === "changed", unsupported = offer.state === "unsupported";
      const names = offer.head.rows?.filter(r => !r.used).map(r => r.name || r.id).join(", ") || "Project settings";
      const options = unsupported ? [] : [{label:changed ? "Open as separate copy" : "Restore draft",value:changed ? "separate" : "restore",role:"primary"}];
      if (!changed && !unsupported && (offers.length > 1 || asked.size > 1)) options.push({label:"Open as separate copy",value:"separate"});
      // Keeping the draft for later is the way out (Escape too): it leaves the offer for the next open, as Cancel did.
      options.push({label:"Discard draft",value:"discard"},{label:"Keep for later",value:"keep",role:"dismiss"});
      const message = unsupported ? "A newer Waffle version created this private draft." :
        names + (changed ? (offer.fault ? " could not be compared with the saved project. " + offer.fault : " changed after this private draft began.") + " Open the recovered documents and their linked sheets and libraries in a separate copy." :
        " has unsaved changes from " + (offer.open ? "another window" : "when the project was last open") + ". Restore them to continue editing.");
      const written = offer.head.written && WaffleNavCommon.when(offer.head.written);
      const answer = await confirm(written ? message + " Draft recorded " + written + "." : message,"Recover private draft",options,{cancel:false});
      // (One that cannot be restored is kept, and the drafts it had taken in are offered.)
      if (answer && ctx.session() === session) await session.resolveDraft(offer,answer).catch(error => { if (ctx.session() === session) ctx.info(label(error)); });
    }
  }
  // A folder open is one leave-project transaction (shell/project-io-staging/leave-project.js): asked first, asked again before the
  // host and editor adopt the folder together, committed with the adoption. fromSave: a Save
  // reopening its own project from the folder it just wrote, the same project ("save-reopen"), so nobody is asked.
  async function open(folder, ctx, options = {}) {
    const H = folder.host || globalThis.WaffleHost;
    if (options.fromSave && H === globalThis.WaffleHost && ctx.hasOtherNativeFolder?.()) {
      const closedOther = await ctx.closeOtherNativeFolderForSave?.();
      if (!closedOther) {
        await H.folderClose?.({grant:folder.grant});
        ctx.info("Saved a copy to disk. Close the other disk project before opening this folder in this window.");
        return false;
      }
    }
    const replacesNative = !options.fromSave && H === globalThis.WaffleHost && !!ctx.hasNativeFolder?.();
    if (replacesNative) {
      const nativeId = ctx.nativeFolderProjectId?.();
      if (nativeId && nativeId !== ctx.host().activeProjectId?.()) {
        if (!await ctx.host().activateProject?.(nativeId)) {
          await H.folderClose?.({grant:folder.grant});
          return false;
        }
      }
    }
    const adding = !options.fromSave && !replacesNative && !ctx.host().isStarter?.();
    const reason = options.fromSave ? "save-reopen" : adding ? "activate" : "switch";
    const leaveOpts = adding ? {reason, settled:true} : {reason};
    const leave = ctx.leave?.(leaveOpts) || globalThis.WaffleLeaveProject.begin(ctx.host(),leaveOpts);
    try { return await opening(folder, ctx, leave, options); } finally { leave.cancel(); }
  }
  async function opening(folder, ctx, leave, {signal, current, fromSave = false, expectedProjectId} = {}) {
    const H = folder.host || globalThis.WaffleHost;
    if (!await leave.ask()) {
      globalThis.WaffleDiagnostics?.performance?.begin("project","load")?.end("cancelled");
      await H.folderClose?.({grant:folder.grant});
      return false;
    }
    const timing = globalThis.WaffleDiagnostics?.performance?.begin("project","load");
    const U = globalThis.WaffleUndoStore;
    let session, fileSession, journal, off, subscribed, outcome = "failed", lost = 0;
    // What the folder puts into the project the editor shows enters its undo store as an outside change. A drag makes way
    // for a change on disk. What is read late is only added, one after another while the window is in use: it enters
    // behind the step of the drag (held).
    function enter(project, apply, changed, late = false) {
      if (ctx.project() !== project) apply();
      else if (late) lost += U.reconcile(project, apply, {...changed, held:ctx.host().drag?.()?.before});
      else ctx.outside(() => { lost += U.reconcile(project, apply, changed); });
    }
    function install({result,old,list,at,project,external,batch}) {
      const owner = old || result.owner, block = result.kind === "block", library = result.kind === "library", mutate = () => {
        if (old) globalThis.WaffleFolderProject.update(old, result.owner); else list.splice(at,0,owner);
        if (block) project.layoutBlocks = list;
      };
      if (batch) mutate();
      else enter(project, mutate, block ? {fields:["layoutBlocks"]} : {doc: !library && old || null, library: library && [owner], structureChanged: !old && !library}, !external);
      return owner;
    }
    const preparedOwners = new WeakSet();
    function prepareOwner(owner) {
      if (folder.standalone && owner.kind === "drawing" && !owner.drawing)
        return WaffleLazy.need("WaffleDrawing").then(drawing => { owner.drawing = drawing.normalize({}); });
      // What follows an edit of it. (While the folder opens, the whole project is asked about below.)
      const follows = session && WaffleLazy.forContent(session.project,{documents:[owner]});
      if (owner.kind !== "pcb") return follows;
      // What draws the board, and what an edit of it needs (its dimensions follow as it is installed).
      preparedOwners.add(owner);
      const project = {documents:[owner],library:[]}, modules = globalThis.WaffleLazy?.boardRenderers(project);
      return Promise.all([follows, modules?.length && WaffleLazy.need(modules), ctx.host().prepareWorkbench?.(project,{starterView:false})]);
    }
    try {
      if (folder.status?.state === "conflict" && !await reviewJournal(folder,ctx)) {
        outcome = "cancelled";
        await H.folderClose?.({grant:folder.grant});
        return false;
      }
      session = await globalThis.WaffleFolderProject.open(folder,{host:H,install,prepareOwner,signal,
        // This project's own journal records the edit it left for later, whichever project is in front.
        settle:() => journal?.settleLater(),
        afterMove:() => ctx.session() === session ? ctx.host().afterWorkspaceGesture?.(() => {}) : undefined,
        holding:() => ctx.session() === session && globalThis.WaffleLeaveProject.holding(ctx.host(),{reason:"activate",settled:true}),
        pendingDownload:fromSave && ctx.host().isDirty(),
        restoreDraft:options => restoreDraft(ctx,options),
        installDefinitions:(project,apply,ids) => enter(project,apply,{library:ids ?? true},true),
        installSettings:(project,apply,ordered) => enter(project,apply,{fields:true,structureChanged:ordered,library:ordered}),
        lostSteps:() => { const steps = lost; lost = 0; return steps; },
        // Documents removed outside Waffle leave the editor's project as an outside change enters it. When the
        // shown document is one of them, the first open tab left, else the first document, shows instead.
        uninstall(project,apply,ids) {
          const definitions = project.library.filter(d => ids.includes(d.id)), shown = ctx.project() === project && ids.includes(ctx.current());
          enter(project,apply,{structureChanged:true,library:definitions.length > 0 && definitions,fields:["layoutBlocks"]});
          if (!shown) return;
          const next = tabs(session,null)[0] || session.documents()[0];
          if (next) ctx.host().selectDocument(next.id);
        },
        ignoredStores:async () => (await WaffleLazy.need("WaffleImportSidecars")).ignoreText,
        prepareSidecars:async options => (await WaffleLazy.need("WaffleProjectArchiveUI")).sidecarPlan({host:ctx.host(),fileSession,...options})});
      if (expectedProjectId && session.project.id !== expectedProjectId) throw Error("The selected project does not match this link.");
      const editor = ctx.host(), edited = editor.authoredRevision?.();
      // prepareOwner already prepared the workbench for every hydrated PCB document; avoid repeating that walk.
      const allPrepared = session.project.documents.length > 0 && session.project.documents.every(d => preparedOwners.has(d));
      await Promise.all([
        session.project.rules?.list?.length && !globalThis.WaffleDesignQueryRecord && WaffleLazy.need("WaffleDesignQueryRecord"),
        globalThis.WaffleLazy?.forProject(session.project),
        !allPrepared && editor.prepareWorkbench?.(session.project,{starterView:false})
      ]);
      // A Save's reopen holds only what it saved: an edit made since stops it. Any other open asks again instead.
      if (!leave.current() || fromSave && editor.authoredRevision?.() !== edited || current && !current()) {
        outcome = "cancelled";
        throw Error(t("import_save.folder.changed_before_open"));
      }
      if (!await leave.ready()) {
        outcome = "cancelled";
        await session.close();
        await H.folderClose?.({grant:folder.grant});
        return false;
      }
      // macOS and Linux retire the previous grant during folderAdopt. Hold the
      // approved state only for the handoff, never while reading or prompting.
      let checkRecovery;
      const previous = ctx.session();
      const ready = leave.current() && (!current || current());
      const release = ready && H === globalThis.WaffleHost ? editor.beginFolderAdoption?.(leave) : undefined;
      if (!ready || release === null) {
        outcome = "cancelled";
        throw Error(t("import_save.folder.changed_before_open"));
      }
      try {
        if (release) previous?.setParked?.(true);
        const unchanged = WaffleProjectSession.capture(editor, {revision:true});
        if (await H.folderAdopt({grant:folder.grant,fromSave}) === false) throw Error("The folder could not be opened.");
        // After native adoption cancellation cannot restore the previous grant.
        if (!unchanged() || !leave.current() || !release && current && !current()) {
          outcome = "cancelled";
          throw Error(t("import_save.folder.changed_before_open"));
        }
        checkRecovery = publish(editor);
      } finally {
        release?.();
        if (release && previous && previous === ctx.session()) previous.setParked?.(false);
      }
      finishOpening(checkRecovery);
      outcome = "completed";
      return true;
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "cancelled" || error?.code === "stale_target") outcome = "cancelled";
      off?.(); subscribed?.();
      await session?.close();
      throw error;
    } finally { timing?.end(outcome); }

    function publish(editor) {
      let draftWarningShown = false;
      function showDraftWarning(text) {
        if (!globalThis.document?.body) return;
        draftWarningShown = true;
        const show = U => {
          if (ctx.session() === session && draftWarningShown && session.draftMetrics?.()?.error === text)
            U.warning(globalThis.WaffleAutosave, ctx.host(), text, session);
        };
        if (globalThis.WaffleRecover) show(globalThis.WaffleRecover);
        else WaffleLazy.need("WaffleRecover").then(show, error => { if (ctx.session() === session) ctx.info(label(error)); });
      }
      function hideDraftWarning() {
        if (!draftWarningShown) return;
        draftWarningShown = false;
        globalThis.WaffleRecover?.hideWarning?.(session);
      }
      off = U.onAuthored((records, dir, project, action, restored) => {
        for (const seen of session.restoredDrafts || []) seen(records,dir);
        if (ctx.session() !== session || project !== session.project || ctx.derived()) return;
        const changes = ownerChanges(records, dir, project);
        const sheetStructure = changes.some(change => change.kind === "schematic" && (change.owner || change.deleted));
        const atomic = sheetStructure || atomicWork.has(session) || /^(eco|update-from-schematic|annotate)/.test(action || "") ||
          bindingChangesOwner(records, changes);
        if (changes.length) session.record(changes,{atomic,restored});
      });
      subscribed = session.on((event, detail) => {
        if (event === "outside") return outside(session, detail, ctx);
        if (ctx.session() !== session) {
          if (event === "dirty" || event === "saved") ctx.syncEntryDirty?.(session);
          return;
        }
        if (event === "dirty" || event === "saved") ctx.dirty(session.dirty);
        if (event === "saving") ctx.saving?.(session.pendingWrites > 0);
        if (event === "write-start" || event === "write-stop") ctx.pending(event === "write-start");
        if (event === "loaded" && detail.purpose !== "idle") ctx.updated(detail);
        // The project's fields read from disk may name another working revision: the status chip follows.
        if (event === "loaded" && detail.kind === "project") globalThis.WaffleRevisionsUI?.sync?.(true);
        if (event === "diagnostic") ctx.info(detail.message);
        if (event === "draft-error") {
          if (detail.message) showDraftWarning(detail.message);
          else hideDraftWarning();
        }
        // Another window's open draft followed here: what happened and where this window's work went.
        if (event === "revision-switched") { globalThis.WaffleRevisionsUI?.sync?.(true); ctx.info(detail.message); }
        // A follow keeps what was typed into a field and not committed yet: the field commits it first.
        if (event === "commit-pending") {
          const field = globalThis.document?.activeElement;
          if (field && field !== globalThis.document.body && field.matches?.("input,textarea,select,[contenteditable]")) field.blur();
        }
        if (event === "journal-conflict") reviewJournal(session,ctx).then(resolved => {
          if (resolved && ctx.session() === session) return session.synchronize(detail.paths || [],true);
        }).catch(error => { if (error.name !== "AbortError" && ctx.session() === session) ctx.info(label(error)); });
      });
      let restoredSplit = false, recoveryChecked = false, explorerQueued = false;
      let offering, firstOffer;
      const opened = new Promise(resolve => { firstOffer = resolve; }), offer = () => offering ??= offerDrafts(session,ctx).finally(() => { offering = null; });
      const checkRecovery = () => {
        if (recoveryChecked || ctx.session() !== session) return;
        recoveryChecked = true;
        firstOffer();
        offer().catch(error => { if (ctx.session() === session) ctx.info(label(error)); }).finally(() => {
          if (ctx.session() !== session) return;
          session.workspaceRecoveryReady = true;
          if (globalThis.WafflePrefs?.get("butter.windows") === true)
            globalThis.dispatchEvent?.(new Event("atrium-window-workspace-ready"));
        });
      };
      // (File › Recover asks again about a draft kept for later, or joins the offer of a project that is just opening.)
      session.reviewDrafts = () => opened.then(offer);
      session.onPaint = () => {
        if (explorers.has(session)) ctx.explorer();
        else if (!explorerQueued) {
          explorerQueued = true;
          // The first active canvas frame has been drawn. Leave its next presentation
          // update clear of the initial batch of Explorer rows.
          requestAnimationFrame(() => {
            if (ctx.session() !== session) return;
            explorers.set(session,{limit:48});
            ctx.explorer();
          });
        }
        if (!restoredSplit) { restoredSplit = true; restoreSplit(session,ctx.host()); }
        checkRecovery();
      };
      // (Closing the project can end a drag: that edit is recorded, for the draft, before the session stops listening.)
      ctx.adopt(session, () => { hideDraftWarning(); journal?.settleLater(); off(); subscribed(); return session.close().catch(() => {}); }, {fromSave, nativeHost:H === globalThis.WaffleHost});
      journal = globalThis.WaffleJournal.currentInstance();
      if (session.dirty) ctx.dirty(true);
      fileSession = editor.fileSession();
      leave.commit();
      return checkRecovery;
    }

    function finishOpening(checkRecovery) {
      timing?.ready();
      // A folder opened by Finder can be occluded from its first frame. WebKit suppresses rAF
      // there. Its explicit Open still needs a single recovery check before the user edits it.
      if (globalThis.document?.visibilityState === "hidden") queueMicrotask(checkRecovery);
      else requestAnimationFrame(() => requestAnimationFrame(checkRecovery));
      let reports;
      session.ensureImportReports = () => {
        // Undo can restore an edit made before the first lazy import-report read.
        if (ctx.session()!==session || !session.hasImportIndexes() || WaffleKernelHost.get("importReports")?.capture()?.loadedRetained || !WaffleKernelHost.get("importReports") && !WaffleLazy.forAction("import-report")?.length) return Promise.resolve();
        return reports ||= (async () => {
          const refs = session.importIndexes();
          const host = ctx.host();
          const archive = await WaffleLazy.need("WaffleProjectArchiveUI");
          const lease = await session.readLease({purpose:"import reports"});
          try { await archive.restoreSidecars({host,session:fileSession,refs,lease}); }
          finally { await lease.release(); }
        })().finally(() => { reports = null; });
      };
      ctx.info(session.initialDiagnostic || (session.readOnly ? "This Waffle folder is read-only." : "Opened " + session.project.name));
      // Say now, not when the import reports first load, if the project opens without one of its import records.
      if (session.hasImportIndexes()) (async () => {
        const lease = await session.readLease({purpose:"import records"});
        let lost;
        // Another project can take the window while the lease waits: a parked folder is not read.
        try {
          if (ctx.session() !== session) return;
          lost = await session.probeImportRecords(lease);
        } finally { await lease.release(); }
        if (lost.length && ctx.session() === session) await (await WaffleLazy.need("WaffleProjectArchiveUI")).announceUnreadable(ctx.host(),fileSession,lost);
      })().catch(error => { if (ctx.session() === session) ctx.info(label(error)); });
    }
  }
  function present(session, id) {
    if (!session || session.activeId !== id || session.hasPresented(id)) return;
    if (!session.paintQueued) {
      session.paintQueued = true;
      requestAnimationFrame(() => { session.paintQueued = false;
        if (session.activeId === id) { session.presented(id); session.onPaint?.(id); } });
    }
  }
  function explorerDocuments(session) {
    const layout = explorers.get(session);
    if (!layout || !session.hasPresented(session.activeId)) return tabs(session,session.activeId);
    const documents = session.documentWindow(layout.limit + 1,null);
    const hasMore = documents.length > layout.limit;
    if (hasMore) {
      documents.pop();
      if (!layout.more) {
        const more = layout.more = document.createElement("button");
        more.type = "button"; more.className = "nav-row ui-project-more"; more.textContent = "Show more documents";
        more.setAttribute("role","treeitem");
        more.onclick = () => { layout.limit += 48; session.onPaint?.(); };
      }
    }
    // (The active document is listed even past the limit, while it is still a document of the project.)
    const active = session.document(session.activeId);
    if (active && !documents.some(d => d.id === session.activeId)) documents.push(active);
    return {documents,more:hasMore ? layout.more : undefined};
  }
  function tabs(session, id) {
    return [...new Set([...(session.localState.openTabs || []),id])].map(doc => session.document(doc)).filter(Boolean);
  }
  function rememberView(session, activeDocument, views) {
    const openTabs = [...new Set([...(session.localState.openTabs || []), activeDocument])];
    const cameras = Object.fromEntries([...views].map(([id, x]) => [id,{...x,hidden:[...x.hidden]}]));
    session.setView({activeDocument, openTabs, cameras});
  }
  function restoreSplit(session,host) {
    const split = session.localState.split;
    if (!split || split.doc === session.activeId || !session.getDocumentRef(split.doc)) return;
    requestAnimationFrame(() => {
      if (host.folderProject() !== session || session.localState.split !== split || host.panes().length > 1) return;
      host.openSplit(split.orientation,split.doc,{ratio:split.ratio});
    });
  }
  function revertOwner(session,id,host) {
    return session.discardDocument(id,previous => host.edit(Waffle.locks.declared("restored",() => globalThis.WaffleFolderProject.update(host.docById(id),previous)),"Don’t save",() => whole(host.docById(id)),{documents:[id]}));
  }
  function restoreView(session, views) {
    for (const [id, v] of Object.entries(session.localState.cameras || {})) {
      if (v?.view && session.getDocumentRef(id)) views.set(id, {...v, hidden:new Set(v.hidden || [])});
    }
  }
  // A question: Cancel (the dismiss; cancel:false leaves it out) and the answers in options ({label, value, role,
  // variant, default}; a "Keep …" answer may be the dismiss when there is no Cancel). Resolves the value of the answer
  // pressed, or null for Cancel and for Escape without a dismiss of its own.
  async function confirm(message, name, options, {cancel = true} = {}) {
    let value = null;
    const text = document.createElement("p");
    text.textContent = message;
    const d = WaffleShell.dialog({title:name, body:[text],
      actions:[...(cancel ? [{label:"Cancel", role:"dismiss", run:() => {}}] : []), ...options.map(({value:chosen, ...action}) => ({...action, run:() => { value = chosen; }}))]});
    await d.done;
    return value;
  }
  // What a change made outside Waffle asks, one prompt at a time for each session (as offerDrafts): a later
  // change waits behind the open prompt, and a conflict the open prompt shows is never asked again while it is
  // open. A session in the background keeps its prompts until it shows again (setParked tells its conflicts again).
  const prompts = new WeakMap();
  // read: in a project with board revisions, changes read from disk are recorded and Undo stops after them (one seal
  // point, as Release has): an older step would bring back a design or a revision list another window replaced.
  function outside(session, {notice, edited, conflicts: raised, read}, ctx) {
    if (read && ctx.session() === session) {
      ctx.host?.()?.sealHistory?.({read: true});
      globalThis.WaffleRevisionsUI?.sync?.(true);
    }
    let q = prompts.get(session);
    if (!q) prompts.set(session, q = {notices:[], edited:new Map(), conflicts:new Map(), open:new Set(), asking:false});
    if (notice) q.notices.push(notice);
    for (const row of edited) q.edited.set(row.id,row);
    for (const detail of raised) if (!q.open.has(detail)) q.conflicts.set(detail.id,detail);
    if (!q.asking && ctx.session() === session) ask(session,ctx,q);
  }
  async function ask(session, ctx, q) {
    q.asking = true;
    try {
      for (const notice of q.notices.splice(0)) ctx.info(notice);
      while (ctx.session() === session) {
        let prompt, batch = [];
        if (q.edited.size) {
          const rows = [...q.edited.values()];
          prompt = () => askRemoved(session,ctx,rows);
          q.edited.clear();
        } else {
          const live = session.conflicts;
          for (const detail of q.conflicts.values()) if (live.get(detail.id) !== detail) q.conflicts.delete(detail.id);
          const missing = [...q.conflicts.values()].filter(detail => !detail.disk);
          batch = missing.length ? missing : [...q.conflicts.values()].slice(0,1);
          if (!batch.length) break;
          prompt = () => missing.length ? askMissing(session,ctx,batch) : askChanged(session,ctx,batch[0]);
        }
        for (const detail of batch) { q.conflicts.delete(detail.id); q.open.add(detail); }
        try { await prompt(); }
        catch (error) { ctx.info(label(error)); }
        finally { for (const detail of batch) q.open.delete(detail); }
      }
    } finally { q.asking = false; }
  }
  const named = names => names.length === 1 ? names[0] : names.slice(0,-1).join(", ") + " and " + names.at(-1);
  // Removed from the project outside Waffle with unsaved edits here: kept (written back on the next save) or discarded.
  async function askRemoved(session, ctx, rows) {
    const current = () => ctx.session() === session;
    rows = rows.map(session.reviewRemoved).filter(Boolean);
    if (!rows.length) return;
    const one = rows.length === 1, names = named(rows.map(row => row.name));
    const message = names + (one ? " was removed from the project outside Waffle and has unsaved changes here. Keep it in the project to write it back on the next save, or discard it." :
      " were removed from the project outside Waffle and have unsaved changes here. Keep them in the project to write them back on the next save, or discard them.");
    const choice = await confirm(message, one ? "Document removed" : "Documents removed", [
      {label:"Keep in project", value:"keep", role:"primary"},
      {label:one ? "Discard document" : "Discard documents", value:"discard", variant:"danger", default:false}], {cancel:false});
    if (choice !== "discard" || !current()) return;
    const discarded = await session.discardRemoved(rows,current);
    if (!current()) return;
    if (discarded === null) return askRemoved(session,ctx,rows);
    if (discarded) ctx.info(discarded === 1 ? "Discarded 1 document." : "Discarded " + discarded + " documents.");
  }
  // Still listed, file gone: one prompt for all of them. Restore writes back each saved copy; Locate takes a
  // file for one document.
  async function askMissing(session, ctx, batch) {
    const one = batch.length === 1, saved = batch.filter(detail => detail.base), choices = [];
    if (saved.length) choices.push({label:saved.length === 1 ? "Restore saved copy" : "Restore saved copies", value:"restore", role:one ? "alternative" : "primary"});
    if (one) choices.push({label:"Locate document…", value:"locate", role:"primary"});
    const message = one ? batch[0].message : named(batch.map(detail => detail.name)) + " are missing on disk. " +
      (saved.length ? "Restore the saved copies. " : "") + "Cancel keeps these copies open; you can save them to a new folder.";
    const choice = await confirm(message, one ? "Document missing" : "Documents missing", choices);
    if (!choice) return;
    let restored = 0;
    if (choice === "locate") {
      const [detail] = batch, file = await globalThis.WaffleHost?.pickFile?.([detail.path.match(/\.[^.]+$/)?.[0]]);
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (session.conflicts.get(detail.id) !== detail) return;
      await session.restoreMissing(detail.id,bytes);
      restored = 1;
    } else for (const detail of saved) if (session.conflicts.get(detail.id) === detail) {
      await session.restoreMissing(detail.id);
      restored++;
    }
    if (restored && session === ctx.session()) ctx.info(restored === 1 ? "Document restored." : restored + " documents restored.");
  }
  async function askChanged(session, ctx, detail) {
    const settings = detail.id === session.project.id;
    const actions = [{label:"Keep my changes", value:"keep"}, {label:"Use disk version", value:"disk"}];
    // (Without the saved copy both came from, nothing tells whose change is whose.)
    if (!settings && detail.base) actions.push({label:"Merge", value:"merge", role:"primary"});
    const choice = await confirm(detail.message, settings ? "Project settings changed on disk" : "Document changed on disk", actions);
    if (choice && ctx.session() === session && session.conflicts.get(detail.id) === detail) await session.resolveConflict(detail.id, choice);
    if (ctx.session() === session) ctx.dirty(session.dirty);
    else ctx.syncEntryDirty?.(session);
  }
  function reviewJournal(folder,ctx) {
    const {grant} = folder;
    if (conflicts.has(grant)) return conflicts.get(grant);
    const inspect = async () => {
      const H = globalThis.WaffleHost, info = await H.folderConflict({grant});
      const paths = new Set(info.paths), rows = [], K = await globalThis.WaffleLazy.need("WaffleUIKit");
      const message = document.createElement("p");
      message.textContent = "These files changed on disk after your last save. Choose the version to keep for each file.";
      // What went wrong (a choice missing, an export or the apply failed) is the footer's status.
      let dialog;
      const say = (text,tone) => dialog.update({status:K.statusLine(text,{tone})});
      async function download(member,side) {
        const parts = [];
        let offset = 0, eof = false;
        while (!eof) {
          const reply = await H.folderConflictRead({grant,transaction:info.transaction,path:member.path,side,offset,length:1024*1024});
          if (reply.sha256 !== (side === "staged" ? member.desired?.sha256 : member.current) ||
              reply.offset !== offset || !reply.eof && !reply.length) throw Error("The conflict changed. Review it again.");
          parts.push(Uint8Array.from(atob(reply.data),c => c.charCodeAt(0)));
          offset += reply.length; eof = reply.eof;
        }
        const bytes = new Uint8Array(offset);
        let at = 0; for (const part of parts) {bytes.set(part,at);at += part.length;}
        await ctx.host().exportFile(member.path.split("/").pop(),bytes);
      }
      // Each path is one row: the version to keep, the merged records when the user writes them, and an export of
      // each side that exists, stacked in the value column.
      for (const member of info.plan.filter(row => paths.has(row.path))) {
        const choose = K.select([["","Choose a version"],["external","Keep disk version"],["staged","Use your saved version"],
          ...(/\.(waffle|wsch|wpcb|wdraw|wpanel|wlib|wblock)$/.test(member.path) ? [["merged","Enter a merged version"]] : [])],{label:member.path});
        const merged = K.el("textarea","ui-field");
        merged.setAttribute("aria-label","Merged version of " + member.path); merged.hidden = true; merged.spellcheck = false; merged.rows = 3;
        choose.onchange = () => { merged.hidden = choose.value !== "merged"; };
        const exports = [["external","Export disk version",member.current],["staged","Export your saved version",member.desired]].filter(([, , exists]) => exists)
          .map(([side,text]) => K.button(text,{size:"sm",run:() => download(member,side).catch(error => say(label(error),"danger"))}));
        const value = K.el("div","external-choice"), sides = K.el("div","external-exports");
        sides.append(...exports);
        value.append(choose,merged,...(exports.length ? [sides] : []));
        rows.push({row:K.propRow(member.path,value,{top:true}),member,choose,merged});
      }
      if (!rows.length) throw Error("The folder is awaiting recovery. Open it again when recovery completes.");
      let resolved = false;
      dialog = globalThis.WaffleShell.dialog({scope:"app", title:"Resolve external changes",labelWidth:120,body:[message,...rows.map(r => r.row)],
        actions:[{label:"Cancel",role:"dismiss"},{label:"Apply choices",role:"primary",async run() {
          if (rows.some(r => !r.choose.value || r.choose.value === "merged" && !r.merged.value.trim())) {
            say("Choose one version for each file."); return false;
          }
          const choices = rows.map(({member,choose,merged}) => ({path:member.path,current:member.current,use:choose.value,
            ...(choose.value === "merged" ? {text:merged.value} : {})}));
          try {
            const merges = choices.filter(choice => choice.use === "merged");
            if (merges.length) {
              const worker = globalThis.WaffleFolderProject.workerIO();
              try {for (const {path,text} of merges) await worker.run("validateMerged",{path,text});}
              finally {worker.close();}
            }
            resolved = !!(await H.folderResolve({grant,transaction:info.transaction,choices}))?.saved;
          }
          catch (error) { say(label(error),"danger"); }
          return resolved;
        }}]});
      await dialog.done;
      return resolved;
    };
    const job = inspect().finally(() => conflicts.delete(grant));
    conflicts.set(grant,job);
    return job;
  }
  async function downloadSaved(session,ctx) {
    const archive=await WaffleLazy.need("WaffleProjectArchiveUI");
    return archive.save({host:ctx.host(),current:session});
  }
  async function save(session, ctx, {all = false, only, download = true} = {}) {
    if (session.standalone) {
      if (session.standalone.readOnly) { ctx.info(session.standalone.notice); return false; }
      only = [session.standalone.id]; all = false;
      if (session.dirty) {
        try { await session.standalone.beforeSave?.(); }
        catch (error) { ctx.info(label(error)); return false; }
        if (ctx.session() !== session) return false;
      }
    }
    const started = performance.now();
    ctx.flush();
    ctx.info("Saving…");
    const editorMs = performance.now() - started;
    try {
      let result = await session.save({documentId:ctx.current(), all, only, started, editorMs});
      if (result.needsSaveAll) {
        if (ctx.session() !== session) return false;
        const go = await confirm("This change depends on edits in other project files.", "Save changes in the other project files?",
          [{label:"Save all", value:true, role:"primary"}]);
        if (ctx.session() !== session) return false;
        if (!go) { ctx.info("Save cancelled."); return false; }
        result = await session.save({all:true});
      }
      if (!result.clean) session.noteSaveStatus();
      if (result.saved && session.temporary) {
        if (download) return await downloadSaved(session,ctx);
        if (ctx.session() === session) ctx.info(session.dirty
          ? "Saved in memory only. Download a ZIP to keep your changes." : "No unsaved changes in this document");
        return true;
      }
      if (ctx.session() === session) ctx.info(result.clean ? "No unsaved changes in this document" : session.dirty ? "Saved · other changes remain" : "Saved");
      return result.saved;
    } catch (error) { if (ctx.session() === session) ctx.info(label(error)); return false; }
  }
  // Reads the project's first board (a sheet) when none has been read yet. Null when one has, or the project has none.
  function readFirst(session, kind) {
    const row = !session.project.documents.some(d => d.kind === kind) && session.documents().find(d => d.kind === kind);
    return row ? session.requireClosure({purpose:"navigation",only:[row.id]}) : null;
  }
  // Whether a command waits for what it reads (keymap.js PROJECT_COMMANDS). It runs then.
  // report: the status line, for the wait and for a refusal.
  function workflow(session, action, run, report) {
    if (action==="rules" && session?.hasImportIndexes() && !WaffleKernelHost.get("importReports")?.capture()?.loadedRetained) {
      session.ensureImportReports().then(run,error=>report(label(error)));
      return true;
    }
    const library = ["library-place","library-panel","library-catalogue"].includes(action);
    const own = library || action === "blocks", purpose = library ? "library-import" : action;
    if (!session) return false;
    const {wholeProject} = WaffleKeymap;
    const first = () => wholeProject(action, "board") && readFirst(session, "pcb") || wholeProject(action, "sheet") && readFirst(session, "schematic");
    let reading;
    if ((own || wholeProject(action, "all")) && !session.completeFor(purpose)) {
      report(t("import_save.folder.reading"));
      reading = session.requireClosure({purpose}).then(first);
    } else reading = first();
    if (reading) reading.then(run, error => report(label(error)));
    return !!reading;
  }
  async function create(ctx, {name, source, entry, entries, entryDocument = ctx.current(), signal, download = true, firstSave = false} = {}) {
    const native = globalThis.WaffleHost;
    ctx.flush?.();
    const host = ctx.host(), prior = ctx.session(), current = ctx.project(), session = host.fileSession();
    const revision = () => (firstSave ? host.authoredRevision?.() : null) ?? host.revision();
    const started = revision();
    const same = () => host.fileSession() === session && ctx.project() === current && revision() === started;
    let superseded = false;
    const checkAuthored = () => {
      signal?.throwIfAborted();
      if (firstSave && !same()) {
        superseded = true;
        throw Error(t("import_save.folder.changed_before_save"));
      }
    };
    let stem = String(name || current.name || "Project").normalize("NFC").replace(/[\\/:*?"<>|\x00-\x1f]/g,"-").trim().replace(/\.+$/g,"");
    if (!stem || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(stem)) stem = "Project";
    const hostName = stem + ".waffle";
    if (prior?.hasImportIndexes() && !source) await prior.verifySavedVersion({purpose:"save as",signal,localSources:true});
    const target = source ? {manifest:hostName} : native?.chooseProjectFolder ? await native.chooseProjectFolder({mode:"create",name:hostName}) :
      (await WaffleLazy.need("WaffleBrowserProject")).create(hostName);
    if (!target) {
      globalThis.WaffleDiagnostics?.performance?.begin("save","save")?.end("cancelled");
      return false;
    }
    // An untitled project takes the name of the project file it is saved to, which every host names after
    // the chosen folder (Altium names a project after its project file). A named project keeps its name.
    const chosen = String(target.manifest).split(/[\\/]/).pop().replace(/\.waffle$/i,"");
    const renamed = globalThis.WaffleProjectSession.untitled(current.name) ? chosen : null;
    let timing = globalThis.WaffleDiagnostics?.performance?.begin("save","save"), outcome = "cancelled";
    const H = target.host || native;
    let worker;
    const stop = () => worker?.close();
    signal?.addEventListener("abort",stop,{once:true});
    try {
      signal?.throwIfAborted();
      ctx.info(t("import_save.folder.prepare"));
      let prepared;
      if (prior && !source) prepared = await prior.copyTo(target.manifest,signal,renamed);
      else {
        const project = current;
        const archiveLoading = globalThis.WaffleLazy.need("WaffleProjectArchiveUI");
        worker = await globalThis.WaffleFolderProject.conversionWorker(project);
        const archive = await archiveLoading;
        for (;;) {
          checkAuthored();
          const projection = host.revision();
          const converted = await worker.run("convert",{project:renamed ? {...project,name:renamed} : project,
            manifest:target.manifest,entryDocument,provenance:entry?.provenance});
          checkAuthored();
          if (firstSave && host.revision() !== projection) continue;
          const retained = entries?.map(row => row.scopeId === entry?.scopeId ? {...row,
            report:{...row.report,notes:[...(row.report.notes || []),...(converted.modelDiagnostics || []).map(item => item.message || String(item))]}} : row);
          const extras = await archive.sidecarPlan({host,fileSession:session,entries:retained,read:() => null,signal});
          prepared = await worker.run("conversionPlan",{importIndexes:extras.refs,extraMembers:extras.members,extras:extras.plan});
          // Keep the latest completed derived copper without treating a background fill as an edit.
          if (!firstSave || host.revision() === projection) break;
        }
        // Release the conversion worker and its serialized files before committing and opening the folder worker.
        stop(); worker = null;
        const binary = recoveryFiles.get(project);
        if (binary) {
          const paths = new Set(prepared.plan.map(row => row.path));
          for (const [path,data] of binary) if (!paths.has(path)) prepared.plan.unshift({path,expected:null,data});
        }
      }
      const {plan} = prepared;
      checkAuthored();
      signal?.removeEventListener("abort",stop);
      if (source) {
        const files = plan.map(({path,data}) => ({path,data}));
        // The host asks where to put the project, suggesting this name (suffixed when taken) outside
        // the source project folder. A cancelled choice returns false and writes nothing.
        timing?.ready();
        const installed = await H.folderConvertSibling({file:source,manifest:target.manifest,files,version:prepared.version,
          folderName:stem,signal});
        if (!installed) return false;
        const folder = installed.folderProject || installed;
        timing?.end(typeof folder.grant === "string" ? "durable" : "completed");
        timing = null;
        if (!same()) {
          await H.folderClose?.({grant:folder.grant});
          ctx.info(t("import_save.folder.saved_snapshot"));
          return !firstSave;
        }
        if (!await open(folder,ctx,{current:same,fromSave:true})) return false;
        ctx.info(t("import_save.folder.saved",{name:ctx.project().name}));
        return true;
      }
      timing?.ready();
      const committed = await H.folderCommit({grant:target.grant,projectId:prepared.projectId,manifest:target.manifest,plan});
      if (!committed?.saved) throw Error("The new folder could not be saved.");
      timing?.end(plan.length && committed.saved === true && !target.temporary ? "durable" : "completed");
      timing = null;
      if (!same()) {
        await H.folderClose?.({grant:target.grant});
        ctx.info(t(target.temporary ? "import_save.folder.changed_before_save" : "import_save.folder.saved_snapshot"));
        return !firstSave && !target.temporary;
      }
      const opened=await open(target,ctx,{current:same,fromSave:true});
      if (!opened || !target.temporary || !download) return opened;
      const saved = ctx.session();
      return saved?.grant === target.grant && downloadSaved(saved,ctx);
    } catch (error) {
      if (!superseded && !signal?.aborted && error?.name !== "AbortError") outcome = "failed";
      if (target.grant) await H.folderClose?.({grant:target.grant});
      throw error;
    } finally { timing?.end(outcome); signal?.removeEventListener("abort",stop); stop(); }
  }
  function retainRecoveryFiles(project,files) {
    recoveryFiles.set(project,new Map([...files].map(([path,bytes])=>[path,globalThis.WaffleFolderDrafts.base64(bytes)])));
  }
  return Object.freeze({open,save,create,retainRecoveryFiles,readFirst,workflow,atomicEdit,mergeImported,present,ownerChanges,tabs,explorerDocuments,rememberView,restoreView,restoreSplit,revertOwner});
})();
