"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../../kernel/records/revision-record.js");
if (!globalThis.WaffleFormat2Units && typeof require === "function") require("../../kernel/format2/format-2-units.js");
if (!globalThis.WaffleFormat2Values && typeof require === "function") require("../../kernel/format2/format-2-values.js");
if (!globalThis.WaffleJobHost && typeof require === "function") require("../loader-workers/job-host.js");
// The live editor owns visited document projections. The worker owns canonical saved cursors.
// Native hosts own permissions, coherent read leases and durable multi-file transactions.
globalThis.WaffleFolderProject = (() => {
  const {draftState, sameState} = globalThis.WaffleRevisionRecord;
  const docs = new Set(["schematic", "pcb", "drawing", "panel"]);
  // What a project owns by itself: its documents and its reusable layout blocks. (A definition stays for what uses it.)
  const authored = new Set([...docs, "block"]);
  const listOf = (project, kind) => kind === "library" ? project.library : kind === "block" ? (project.layoutBlocks ||= []) : project.documents;
  const listsOf = project => [project.documents, project.library, project.layoutBlocks || []];
  // Puts the entries that ids names in that order. Any other stays behind the one it follows. Returns whether one moved.
  function arrange(list, ids) {
    const at = new Map(ids.map((id,i) => [id,i]));
    let last = -1;
    const next = list.map(entry => [last = at.get(entry.id) ?? last,entry]).sort((a,b) => a[0] - b[0]).map(([,entry]) => entry);
    if (next.every((entry,i) => entry === list[i])) return false;
    list.splice(0,list.length,...next);
    return true;
  }
  const sheetPurposes = new Set(["compile", "erc", "bom", "annotate-reset", "schematic-connections", "schematic-export", "sch-convert-frame"]);
  // Reads that still show a member when one of its definitions cannot be read (with a diagnostic).
  const tolerant = new Set(["visible", "navigation", "idle", "view", "disk", "draft recovery"]);
  const stopped = () => Object.assign(Error("The folder operation was cancelled."), {name: "AbortError"});
  const clone = value => JSON.parse(JSON.stringify(value));
  const check = signal => { if (signal?.aborted) throw stopped(); };
  // Whether b is a as a file keeps it: numbers to the file's digits, a field that is undefined as one that is not
  // there, whatever the order of the fields. Coordinates are kept to the nanometer (a millionth), but which numbers are
  // coordinates is not known here: from a micrometer up the difference is rounding, below it a value in SI units may
  // have changed.
  function same(a, b) {
    if (typeof a === "number" && typeof b === "number") return a === b || Math.abs(a) >= 1e-3 && Math.round(a * 1e6) / 1e6 === b || globalThis.Waffle.projectNumber(a) === b;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return a === b;
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x,i) => same(x,b[i]));
    return !Array.isArray(b) && Object.keys({...a,...b}).every(key => same(a[key],b[key]));
  }
  // A field as the file gives it back. Its writer alone knows the lengths, the angles (rounded, within one turn) and how
  // an arc is kept.
  function kept(key, value) {
    const V = globalThis.WaffleFormat2Values;
    try { return V.decode(V.encode({[key]:value}))[key]; } catch { return value; }   // silent: probe (no file holds such a value)
  }
  // Puts the fields read from disk into the live object. What is equal stays, and what differs is written where the
  // undo store records it (a field, an object of a list with IDs, a field of a container down to depth), so a step
  // meets only the changes the file really has. A board shape that differs comes whole: its cutouts are known by its object.
  function assign(live, fields, depth) {
    for (const [key,value] of Object.entries(fields)) {
      const now = live[key];
      if (same(now,value)) continue;
      if (!depth || key === "boardShape" || !now || !value || typeof now !== "object" || typeof value !== "object" || Array.isArray(now) !== Array.isArray(value)) { if (!same(kept(key,now),value)) live[key] = value; }
      else if (!Array.isArray(value)) update(now,value,depth-1);
      else {
        const held = new Map(now.map(item => [item?.id,item]));
        live[key] = value.map(item => item?.id != null && held.has(item.id) ? update(held.get(item.id),item,0) : item);
      }
    }
    return live;
  }
  // The same for a whole object: a field the file does not have goes.
  function update(live, next, depth = live.items ? 1 : 0) {
    for (const key of Object.keys(live)) if (!(key in next)) delete live[key];
    return assign(live,next,depth);
  }
  const unexpectedModelProof = "A saved body read returned an unexpected model proof.";
  const sha = /^[0-9a-f]{64}$/;
  const stamp = () => globalThis.performance?.now?.() ?? Date.now();
  // A cell edit made against a table that is no longer the saved one (the format-2 model's code).
  const staleTableEdit = error => error?.code === "table-edit-stale";
  // A read failure as the user sees it: the member file it is about first. The error carries that file's path
  // from where it was thrown (a parse, a read); path is the member being read when it does not.
  const located = (error, path) => {
    const file = error?.path || path, message = error?.message || String(error);
    return file && !message.startsWith(file) ? file + ": " + message : message;
  };
  // A project's own settings, the manifest's share of it: everything but its documents, library, layout blocks and blobs, and the
  // frozen revisions' chunks, which a save writes as chunk packs (revisionPlan) and a private draft keeps only as far
  // as no pack holds them (draftCursor).
  function projectSettings(project) {
    const {documents, library, layoutBlocks, blobs, revisionStore, revisionAssets, ...settings} = project; void documents; void library; void layoutBlocks; void blobs; void revisionStore; void revisionAssets;
    return JSON.parse(JSON.stringify(settings));
  }
  const paused = () => globalThis.document?.visibilityState === "hidden" || globalThis.WafflePower?.visible?.() === false ||
    !!globalThis.WafflePower?.efficient?.();
  const BASE_PART = 1 << 20; // bytes: a draft keeps a saved file in parts, so that storing it never holds the page
  // A design comes from the worker as a structured clone: V8 makes a string for every occurrence of a text and a
  // heap number for every coordinate. Before the design is kept, equal texts (texts: those of this reply) become
  // one string, and a pair with a fraction an array of plain doubles, as a slice of such an array is.
  const DOUBLES = [.5,.5];
  function compacted(value, texts) {
    if (typeof value === "string") {
      const held = texts.get(value);
      if (held === undefined) texts.set(value,value);
      return held ?? value;
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const x = value[0], y = value[1];
      if (value.length === 2 && typeof x === "number" && typeof y === "number") {
        if (Number.isInteger(x) && Number.isInteger(y)) return value;
        const pair = DOUBLES.slice();
        pair[0] = x; pair[1] = y;
        return pair;
      }
      for (let k = 0; k < value.length; k++) value[k] = compacted(value[k],texts);
    } else for (const key in value) {
      const held = value[key];
      if (typeof held === "string" || typeof held === "object") value[key] = compacted(held,texts);
    }
    return value;
  }
  // The edits not saved yet, by owner, and the sequence that numbers them. A board edit can still wait in the undo store
  // for its record (journal.js recordLater), and the session knows it once it is recorded. So every read here has it
  // recorded first (settle): nothing is decided, and no moment marked, without the last edit. Two answers leave it
  // waiting: whether an owner is deleted (an edit that waits changes objects only), and recorded, for the edit itself.
  // delete and clear give edits up without a save: the sequence is kept, so that a private draft with this work is not
  // taken for one whose work is still here (discarded). done: the folder has the edits, or a later edit took them back.
  class UnsavedEdits extends Map {
    constructor(settle) { super(); this.settle = settle; this.last = 0; this.discards = new Map(); }
    done(id) { super.delete(id); }
    discard(id) { super.delete(id); this.discards.set(id,this.next()); }
    delete(id) { const had = super.has(id); if (had) this.discard(id); return had; }
    clear() { for (const id of [...super.keys()]) this.discard(id); }
    discarded(id,seq) { return this.discards.get(id) >= seq; }
    get size() { this.settle(); return super.size; }
    get seq() { this.settle(); return this.last; }
    next() { return ++this.last; }
    deleted(id) { return !!super.get(id)?.deleted; }
    get recorded() { return super.size; }
  }
  for (const read of ["get","has","keys","values","entries","forEach",Symbol.iterator])
    UnsavedEdits.prototype[read] = function (...args) { this.settle(); return Map.prototype[read].apply(this,args); };
  // gone(error), if it is given, hears that the worker is lost, and closes this; else its requests fail with that error.
  function workerIO(gone, copperSource = "") {
    const source = !globalThis.WaffleHost && globalThis.WaffleFolderProjectWorkerSource;
    const worker = source ? globalThis.WaffleWorkerPool.blobWorker(copperSource + source) : globalThis.WaffleWorkerPool.script("shell/loader-workers/folder-project-worker.js");
    if (!worker) throw Error("The project worker could not start.");
    const requests = new Map();
    let seq = 0, failed;
    function stop(error) {
      failed = error; worker.terminate();
      for (const job of requests.values()) job.reject(error);
      requests.clear();
    }
    const lost = message => (gone || stop)(Object.assign(Error(message),{code:"worker-lost"}));
    worker.onerror = e => lost(e.message ? "The project worker stopped (" + e.message + ")." : "The project worker could not start.");
    worker.onmessageerror = () => lost("The project worker returned an unreadable result.");
    worker.onmessage = ({data: m}) => {
      const job = requests.get(m.requestId);
      if (!job) return;
      if (m.readId !== undefined) {
        Promise.resolve().then(() => m.paths ? job.readBatch(m.paths,m.refs) : job.read(m.path,m.ref)).then(record =>
          worker.postMessage({requestId:m.requestId,readId:m.readId,record}), error =>
          worker.postMessage({requestId:m.requestId,readId:m.readId,error:error.message})).catch(() => {});
        return;
      }
      if (m.chunk) { job.items.push(...compacted(m.chunk,job.texts)); return; }
      requests.delete(m.requestId);
      if (m.ok) {
        for (const result of Array.isArray(m.result) ? m.result : [m.result]) if (result?.owner) compacted(result.owner,job.texts);
        if (job.items.length) m.result.owner.items = job.items;
        job.resolve(m.result);
      } else job.reject(Object.assign(Error(m.error),m.code && {code:m.code},m.path && {path:m.path}));
    };
    return {
      run(op, value = {}, read, readBatch) {
        if (failed) return Promise.reject(failed);
        return new Promise((resolve, reject) => {
          const id = ++seq;
          requests.set(id,{resolve,reject,read,readBatch,items:[],texts:new Map()});
          // A conversion certifies copper, which is poured round text as this preference letters it.
          const lettering = op === "convert" && {negation:WaffleSchAppearance.singleNegation()};
          try { worker.postMessage({...value,...lettering,op,requestId:id,batch:!!readBatch}); }
          catch (error) { requests.delete(id); reject(error); }
        });
      },
      close(error = stopped()) { if (!failed) stop(error); }
    };
  }
  // Word of what the window has done. A worker that replaces the one it was sent to starts from there: nothing to repeat.
  const told = (op, value) => op === "finishRead" ? !value.review :
    ["accepted","aborted","settleRead","endFollow","forget","dropExternal","invalidateAsset"].includes(op);
  // What cannot be planned as it was captured once these members changed on disk: a save that writes one, and a snapshot or
  // a draft, which begins again with the whole of them.
  const outrun = (op, value, changed) => changed.size > 0 && (op === "designFiles" || op === "draftOwners" ||
    op === "plan" && [value.upgradeOwnerId,...value.changes.map(change => change.id)].some(id => changed.has(id)));
  const coded = (text, code) => Object.assign(Error(text),{code});
  // The one project worker of a session, for as long as it is open. restore(io, held) gives one that replaces a lost one
  // what the window holds, and answers the members whose files changed meanwhile: what was planned from one is refused.
  // A busy worker is never replaced, so there is no limit to its silence: one step of a large save can take as long as a
  // hang would. Nor is it ever given up: the next save tries again.
  function projectWorker(start, restore, of) {
    let newIds = [], closed = false;
    const worker = globalThis.WaffleJobHost.lasting({
      service:{id:"folder-project",owner:"app",recovery:"replay",restarts:Infinity,name:"project worker"}, told,
      // (What it knows of the files, up to a limit of its own: fitted to projects of 400, 24,000 and 72,000 objects.)
      holding:{of,bytes:() => 2e6 + Math.min(65e6,2.7e3 * (of()?.documents || []).reduce((n,d) => n + (d.items?.length || 0),0))},
      start(heard, lost) {
        const io = start(lost);
        return {...io,run:(...args) => io.run(...args).then(value => { if (value?.newIds) ({newIds} = value); return value; })};
      },
      // (Its plans are numbered apart from those of the workers before it.)
      async restore(io, n) {
        const changed = await restore(io,{tokens:n * 2 ** 32,newIds});
        return (op, value) => outrun(op,value,changed) ? coded("The project changed on disk, or could not be read, while the project worker restarted. This window reads it now: try again.","worker-restarted") : null;
      }
    });
    worker.open();
    return {
      run:(op, value = {}, ...read) => closed ? Promise.reject(stopped()) : worker.run(op,value,...read),
      close() { closed = true; worker.close(stopped()); }
    };
  }
  // An operation of several requests begins again, once, when the worker was replaced between them.
  async function throughRestart(operation) {
    try { return await operation(); }
    catch (error) { if (error?.code !== "worker-restarted") throw error; }
    return operation();
  }
  async function conversionWorker(project) {
    if (globalThis.WaffleHost || globalThis.location?.protocol !== "file:") return workerIO();
    const needsCopper = project.documents.some(WaffleCopper.savedByEngine);
    const [,copperSource] = await Promise.all([globalThis.WaffleLazy.need("WaffleFolderProjectWorkerSource"),
      needsCopper ? globalThis.WaffleLazy.need("WaffleFolderCopperWorkerSource") : ""]);
    return workerIO(null,copperSource);
  }
  async function open(folder, o = {}) {
    const host = o.host || globalThis.WaffleHost, worker = projectWorker(o.workerFactory || workerIO,restoreWorker,() => project);
    if (!host?.folderRead || !folder?.grant || !folder.manifest) { worker.close(); throw Error("Open a Waffle project folder."); }
    const {grant} = folder, listeners = new Set(), saved = new Map(), assets = new Map(), owners = new Map();
    const loads = new Map(), assetLoads = new Map(), staged = new Map(), dirty = new UnsavedEdits(o.settle || (() => {})), conflicts = new Map();
    const positions = new Map(), nativeCopies = new Map();
    let nextPosition = 0;
    const readTrace = [], readers = new Set(), hydrationSlices = [];
    let initialDiagnostic, formatDiagnostic;
    let manifestPath = folder.manifest, project, membership, local = {}, firstPresented = false, closed = false;
    let generation = 0, presentedGeneration = -1, readOnly = !!folder.readOnly, writeQueue = Promise.resolve(), pendingSave = 0, lastSave = null;
    let idle, background, foreground, activeDoc, sharedEdit, offPower = null, lastEvent = -1, latestRead = Promise.resolve(), closureRequests = 0;
    // manifestFile: the project file this window goes by, as read, and the saves since.
    let manifestHash, manifestFile = [], newer = false, refreshQueued = false, overflow = false, sidecarsDirty = 0, idleCallbacks = 0;
    // A temporary checkpoint (including one prepared for a PDF) is only in memory.
    // Its edits stay dirty until a standalone ZIP reaches the user.
    let pendingDownload = folder.temporary && o.pendingDownload;
    let viewWrite, viewVersion = 0, drafts;
    // The frozen revisions' chunk packs as saved (revisionPacks) and, once read, the chunks each holds (packIndex).
    // The chunks are read when a revision is first read or frozen, or a save needs them (revisionStore).
    let revisionPacks = [], revisionPacksOf = {}, packIndex = null, revisionLoad = null, savedRevisions = [];
    const savedSequences = new Map(), acknowledgedHashes = new Map();
    const changedPaths = new Set();
    const notify = (kind, detail) => {
      if (kind === "diagnostic" && !listeners.size) initialDiagnostic ||= detail.message;
      if (kind === "dirty" || kind === "saved") drafts?.changed(kind === "saved");
      for (const fn of listeners) try { fn(kind, detail); } catch (e) { globalThis.console?.error?.(e); }
    };
    function indexMembership(refs) {
      const index = new Map();
      positions.clear(); nextPosition = 0;
      for (const ref of refs) {
        // The UI annotates its copies with disk availability. A same-realm worker fallback
        // can return the original frozen descriptor instead of a structured clone.
        index.set(ref.id,Object.isFrozen(ref) ? {...ref} : ref);
        positions.set(ref.id,nextPosition++);
      }
      return index;
    }
    const byPath = path => typeof path === "string" && [...membership.values()].find(row => row.path === path);
    const member = id => membership.get(id);
    const isListed = id => membership.has(id) && !member(id).unlisted;
    const hashOf = id => saved.get(id)?.sha256 || acknowledgedHashes.get(id) || null;
    // A manifest member this window has never read or saved (no saved cursor here).
    const unreadListed = id => isListed(id) && !hashOf(id);
    const unreadListedDoc = id => unreadListed(id) && authored.has(member(id).kind);
    const document = id => owners.get(id) || project.documents.find(d => d.id === id) || member(id);
    function documentWindow(limit = Infinity, include = activeDoc) {
      const rows = [];
      const add = d => { if (rows.length < limit && !dirty.deleted(d.id)) rows.push(d); };
      for (const ref of membership.values()) {
        if (docs.has(ref.kind)) add(owners.get(ref.id) || ref);
        if (rows.length >= limit) break;
      }
      for (const d of project.documents) {
        if (rows.length >= limit) break;
        if (!membership.has(d.id)) add(d);
      }
      if (include && !rows.some(d => d.id === include) && document(include)) rows.push(document(include));
      return rows;
    }
    function nextDocument() {
      for (const r of membership.values())
        if (authored.has(r.kind) && !owners.has(r.id) && !r.missing && !loads.has(r.id) && !dirty.deleted(r.id)) return r;
    }
    // The definitions a design uses, as the library counts them (library-panel.js usage): its parts', its variants'
    // alternates, and the original of each mirrored copy among these.
    function definitionsOf({documents = [], variants, library = []}) {
      const used = new Set(documents.flatMap(d => (d.items || []).map(item => item.def)));
      for (const variant of variants || []) for (const part of Object.values(variant.parts || {})) if (part?.alternate?.def) used.add(part.alternate.def);
      const originals = new Map(library.map(d => [d.id,d.mirrorOf]));
      for (const id of used) if (originals.get(id)) used.add(originals.get(id));
      return used;
    }
    const removesDefinition = row => row.kind === "library" && row.deleted;
    // What was read and is still here. A definition deleted since is read again for a part that uses it.
    const ownerHere = id => dirty.deleted(id) ? undefined : owners.get(id);
    // The definitions a document needs from the folder, as its file named them when it was read. One deleted here (Undo
    // of its first part), or dropped by a save here since, is needed only by a part that still uses it, and not when
    // Redo put it back in the library.
    function neededDefinitions(id) {
      const named = saved.get(id)?.deps.definitions || [], stays = definition => member(definition) && !dirty.deleted(definition);
      if (named.every(stays)) return named;
      const used = definitionsOf({documents:[owners.get(id) || {}]}), here = new Set(project.library.map(d => d.id));
      return named.filter(definition => stays(definition) || used.has(definition) && !here.has(definition));
    }
    // (seq: after every edit so far and before the next.)
    const newOwner = (d, kind = "library") => ({id:d.id,kind,owner:clone(d),name:d.name,put:new Map(),remove:new Set(),seq:dirty.seq+0.5});
    // The unsaved edits as a save or a snapshot takes them. A block the folder does not list is written as new,
    // whether or not an edit of it was heard. A definition a part here uses is never left out: one the
    // folder does not list is written as new, and one the folder lists is not deleted. Nor is one this window never read:
    // it took back only its own.
    function unsavedRows() {
      const unlisted = list => list.filter(d => !dirty.has(d.id) && !isListed(d.id)), library = unlisted(project.library);
      const rows = [...dirty.values(),...unlisted(project.layoutBlocks || []).map(d => newOwner(d,"block"))];
      if (!library.length && !rows.some(removesDefinition)) return rows;
      const used = definitionsOf(project);
      return [...rows.filter(row => !removesDefinition(row) || !unreadListed(row.id) && (!isListed(row.id) || !used.has(row.id))),
        ...library.filter(d => used.has(d.id)).map(d => newOwner(d))];
    }
    // Another program can leave a board's dimensions behind their objects. They follow as its saved copy comes in, which
    // is no edit: the project stays saved, and the next save or snapshot has them (writtenRows). Returns their ids.
    function follow(owner) {
      const [moved] = globalThis.WaffleBoardEdit?.followDimensions(project,[{doc:owner}]) || [];
      return moved && new Set(moved.items.map(item => item.id));
    }
    const followedBoards = () => [...saved.keys()].filter(id => saved.get(id).followed);
    // What a save or a snapshot writes: the unsaved edits, and the dimensions that followed as their board came in.
    // (Those alone do not hold up a save while the board's file is missing.)
    function writtenRows() {
      const unsaved = unsavedRows(), boards = followedBoards();
      if (!boards.length) return unsaved;
      const rows = new Map(unsaved.map(row => [row.id,row]));
      for (const id of boards) {
        const row = rows.get(id), doc = ownerHere(id), {followed} = saved.get(id);
        if (!doc || row?.owner || !row && conflicts.has(id)) continue;
        const put = new Map(row?.put);
        for (const item of doc.items) if (followed.has(item.id)) put.set(item.id,clone(item));
        rows.set(id,{id,kind:doc.kind,name:doc.name,remove:new Set(),seq:dirty.seq+0.5,...row,put});
      }
      return [...rows.values()];
    }
    // These rows with what their boards' files are to say of the copper that an earlier build signed (WaffleCopper
    // priorBases). It goes beside the edits and is none: a merge and a review of the changes go without it. others: an
    // edit of the library or the settings can end the copper of a board that has no edit of its own. That board is
    // written too, unless someone else holds it.
    // (What a save has of the order of the objects, and nothing else tells: engine editDocument.)
    function runsOf({id,put,owner,placed,deleted}) {
      if (deleted || !placed && !owner) return undefined;
      const items = project.documents.find(d => d.id === id)?.items, runs = [];
      if (!items || owner) return items && [[null,items.map(item => item.id),null]];
      let run, before = null;
      for (const {id} of items) {
        if (put.has(id)) { if (!run) runs.push(run = [before,[],null]); run[1].push(id); }
        else { if (run) run[2] = id; run = undefined; before = id; }
      }
      return runs;
    }
    // The IDs of each list an edited member came into before the end, or moved in, as the editor has it.
    const movedLists = rows => listsOf(project).filter(list => rows.some(row => row.moved && list.some(d => d.id === row.id))).map(list => list.map(d => d.id));
    const rewritten = new WeakSet(), rewrites = (doc,bases) => {
      if (bases.length <= 1) return bases.some(([id,basis]) => doc.items.find(item => item.id === id)?.copperBasis !== basis);
      const byId = new Map(doc.items.map(item => [item.id, item]));
      return bases.some(([id,basis]) => byId.get(id)?.copperBasis !== basis);
    };
    function withPrior(rows, {others = true, settings = others && sharedEdit} = {}) {
      const here = new Set(rows.map(row => row.id)), edited = rows.filter(row => row.kind === "library"), out = rows.map(row => {
        const copperBases = row.deleted ? [] : WaffleCopper.priorBases(owners.get(row.id),project,true), runs = runsOf(row);
        return copperBases.length || runs ? {...row,...(copperBases.length && {copperBases}),runs} : row;
      });
      if (others && (settings || edited.length)) for (const doc of owners.values()) {
        if (doc.kind !== "pcb" || here.has(doc.id) || !ownerHere(doc.id) || conflicts.has(doc.id) || !api.canEdit(doc.id) || saved.get(doc.id)?.upgradePending ||
            WaffleKernelHost.collab()?.isDocumentBlocked?.(doc.id)) continue;
        const used = settings || definitionsOf({documents:[doc],library:project.library});
        if (!settings && !edited.some(row => used.has(row.id))) continue;
        const copperBases = WaffleCopper.priorBases(doc,project,true);
        if (copperBases.length && (rewritten.has(doc) || rewrites(doc,copperBases))) out.push({id:doc.id,kind:doc.kind,name:doc.name,put:new Map(),remove:new Set(),seq:dirty.seq+0.5,copperBases});
      }
      return out;
    }
    // The definitions used in the folder once a save has written its documents, for a save that deletes ids. The other
    // files are read: this window may not have opened the document, or another window may have placed the part since. A
    // file that is absent or cannot be read may use them all: they stay.
    async function usedInFolder(reader, ids, written) {
      const used = definitionsOf(project);
      async function read(ref) {
        const [record] = await reader.read([ref.path],{optional:true});
        const shown = record && record.sha256 === hashOf(ref.id) && !dirty.has(ref.id) && project.documents.find(d => d.id === ref.id);
        if (shown) return shown;
        try { if (record) return (await worker.run("draftDependency",{record,ref})).owner; }
        catch { /* silent: probe (as an absent file) */ }
        for (const id of ids) used.add(id);
      }
      for (const ref of membership.values()) if (docs.has(ref.kind) && !ref.unlisted && !written.has(ref.id))
        for (const id of definitionsOf({documents:[await read(ref) || {}]})) used.add(id);
      for (const id of used) {
        const original = (owners.get(id) || isListed(id) && await read(member(id)))?.mirrorOf;
        if (original) used.add(original);
      }
      return used;
    }
    const ownerReady = ref => owners.has(ref.id) && !ref.missing &&
      neededDefinitions(ref.id).every(id => ownerHere(id) && !member(id)?.missing);
    const closureRoots = purpose => [...membership.values()].filter(r => !dirty.deleted(r.id) &&
      (sheetPurposes.has(purpose) ? r.kind === "schematic" :
        purpose === "library-import" ? r.kind === "library" : purpose === "blocks" ? r.kind === "block" : authored.has(r.kind) || r.kind === "library"));
    const readAbort = new AbortController(), hydrating = new Set();
    let nextRead = 0;
    async function readLease({signal, purpose = "read", duringWrite = false, hydrate = false} = {}) {
      check(signal); check(readAbort.signal);
      if (!duringWrite) {
        let writing;
        do {
          writing = writeQueue;
          await writing;
          if (hydrate && synchronizing) await latestRead;
        } while (writing !== writeQueue || hydrate && synchronizing);
      }
      check(signal); check(readAbort.signal);
      let end, lease, verifyModels, leaseHash;
      const finished = new Promise(resolve => { end = resolve; });
      readers.add(finished);
      if (hydrate) hydrating.add(finished);
      const finish = () => { readers.delete(finished); hydrating.delete(finished); end(); };
      try { ({lease,verifyModels,manifestHash:leaseHash} = await host.folderReadLease({grant})); }
      catch (error) { finish(); throw error; }
      let released = false, manifestPinned = hydrate && !!manifestHash && leaseHash === manifestHash;
      // Every read that installs an owner is one (hydrate): the worker keeps it once this window has it, also when
      // the worker that read it is lost in between.
      // Concurrent navigation and closure reads can prepare the same owner. Only
      // the lease that installed it supplies its saved cursor, once per lease.
      const installed = hydrate ? [] : null, loaded = hydrate ? [] : null;
      let readToken;
      function accepted(id, detail) {
        if (hydrate) {
          installed.push(id);
          if (detail) loaded.push(detail);
        } else if (detail) notify("loaded",detail);
      }
      const release = async () => {
        if (released) return;
        released = true;
        try {
          const releasing = host.folderRelease({grant,lease});
          if (readToken && !closed) await Promise.all([releasing,worker.run("finishRead",{readToken,installed})]);
          else await releasing;
          // Refresh only after the saved cursors are ready. An earlier refresh
          // can restart work for the outgoing view during a tab switch.
          if (!closed && loaded?.length) {
            const at = stamp();
            for (const detail of loaded) notify("loaded",detail);
            if (hydrationSlices.length < 2048) hydrationSlices.push(stamp()-at);
          }
        }
        finally { finish(); }
      };
      if (signal?.aborted || closed) { await release(); throw stopped(); }
      async function read(paths, options = {}) {
        if (released) throw Error("The folder read lease is closed.");
        check(options.signal || signal);
        try {
          const manifestAt = (newer || options.member) && !manifestPinned ? paths.indexOf(manifestPath) : 0;
          const pin = manifestAt < 0;
          const requested = manifestAt === 0 ? paths : [manifestPath,...paths.filter(path => path !== manifestPath)];
          // Pin mutable members to the open manifest even before the watcher arrives.
          // A host may refuse the combined byte count. Retry under the same lease.
          let files;
          try { ({files} = await host.folderRead({grant,lease,paths:requested})); }
          catch (error) {
            if (!pin || !options.member || error.name === "AbortError") throw error;
            const root = await host.folderRead({grant,lease,paths:[manifestPath]});
            files = root.files.concat((await host.folderRead({grant,lease,paths})).files);
          }
          check(options.signal || signal); check(readAbort.signal);
          if (files.some(file => Object.hasOwn(file,"model"))) throw Error(unexpectedModelProof);
          const found = new Map(files.map(file => [file.path, file]));
          if (pin && found.get(manifestPath)?.sha256 !== manifestHash) {
            throw Error("The project manifest changed. Reload the folder before opening this document.");
          }
          if (found.has(manifestPath)) manifestPinned = true;
          for (const path of requested) {
            if (!found.has(path)) {
              if (!options.optional) throw Object.assign(Error(path + " is missing from the project folder."), {path});
              continue;
            }
            const f = found.get(path);
            if (readTrace.length < (o.traceLimit || 2048)) readTrace.push({path, purpose: options.purpose || purpose, bytes: f.length, at: stamp(), beforePresentation: !firstPresented});
          }
          return paths.map(p => found.get(p));
        } catch (error) {
          check(options.signal || signal);
          if (options.optional && /missing project member|project member is missing|does not exist|not found/i.test(error.message)) return paths.map(() => null);
          throw error;
        }
      }
      async function readBatch(paths, options = {}) {
        if (paths.length < 2) return read(paths,options);
        try { return await read(paths,options); }
        catch (error) {
          check(options.signal || signal); check(readAbort.signal);
          if (error.message === unexpectedModelProof) throw error;
          // Resolve an aggregate refused by the host's byte limit under the same lease.
          const files = [];
          for (const path of paths) files.push((await read([path],options))[0]);
          return files;
        }
      }
      const bridge = Object.getOwnPropertyDescriptor(globalThis,"WaffleHost");
      const canVerify = bridge?.value === host && !bridge.writable && !bridge.configurable &&
        verifyModels === "gzip-v1" && typeof host.folderReadVerified === "function" && typeof host.isVerifiedFolderRead === "function";
      async function readModelProofs(refs, options) {
        check(options.signal || signal); check(readAbort.signal);
        if (released || !manifestPinned || refs.length < 1 || refs.length > 8)
          throw Error("The saved model verification lease is unavailable.");
        const models = refs.map(({path,sha256,byteLength})=>({path,sha256,byteLength}));
        const paths = models.map(ref=>ref.path);
        const result = await host.folderReadVerified({grant,lease,paths,models});
        check(options.signal || signal); check(readAbort.signal);
        if (!host.isVerifiedFolderRead(result) || result.lease !== lease || result.files.length !== paths.length ||
            paths.some((path,index)=>result.files[index]?.path !== path))
          throw Error("The native model verification did not match its requested files.");
        for (const f of result.files) if (readTrace.length < (o.traceLimit || 2048))
          readTrace.push({path:f.path,purpose:options.purpose||purpose,bytes:f.length,at:stamp(),beforePresentation:!firstPresented});
        return result.files;
      }
      return {grant,lease,read,readBatch,release,accepted,readModelProofs:canVerify ? readModelProofs : undefined,
        get readToken() { if (hydrate) return readToken ??= ++nextRead; }};
    }
    async function withLease(options, fn) {
      const reader = await readLease(options);
      try { return await fn(reader); } finally { await reader.release(); }
    }
    // The host writes the folder while landing is set, and a worker being restored holds a reader: never both at once.
    let landing = null;
    async function beforeCommit() {
      while (readers.size) await Promise.all(readers);
      let landed;
      const writing = landing = new Promise(resolve => { landed = resolve; });
      return () => { if (landing === writing) landing = null; landed(); };
    }
    // The members with no saved copy in the worker: their files changed while it was lost (restoreWorker). They are read
    // again as any outside change, and until then a draft or a snapshot has them whole.
    let baseless = new Set();
    const asHeld = id => ({...member(id),path:saved.get(id)?.path ?? member(id).path,sha256:hashOf(id)});
    // Gives the worker the members whose files are as this window has them (asHeld). Returns the IDs of the others, with
    // those that cannot be read now.
    async function restoreMembers(io, reader, refs) {
      const changed = new Set(), read = async paths => {
        try { return await reader.readBatch(paths,{optional:true}); }
        catch (error) { if (closed || error?.name === "AbortError") throw error; return []; } // silent: probe (its work is refused, and a reload reads it again and says why)
      };
      for await (const [ref,found] of readMembers({read,readBatch:read},refs)) {
        // (A host answers for a group of files with nothing when one of them is missing.)
        const record = found ?? (await read([ref.path]))[0];
        if (record?.sha256 === ref.sha256) await io.run("restore",{record,ref}); else changed.add(ref.id);
      }
      return changed;
    }
    // What a project worker starts from when it replaces a lost one (projectWorker): the project file as this window goes by
    // it, and each member whose file is still the one this window read or wrote. Returns the others. (What the window takes
    // in meanwhile ends in word to the worker of what it never had, and it starts from the window again.) If this worker is
    // lost too, the files are compared all the same, and the error names the documents that are out of date here.
    async function restoreWorker(io, held) {
      if (!manifestFile.length) return new Set();   // (Lost while the folder opened: nothing was read yet.)
      while (landing) await landing;
      let lost = null;
      const next = {run: async (op, value) => {
        if (!lost) try { await io.run(op,value); } catch (error) { if (closed || error.code !== "worker-lost") throw error; lost = error; }
      }};
      await withLease({purpose:"worker restart",duringWrite:true}, async reader => {
        await next.run("restore",{...held,manifest:manifestFile,sha256:manifestHash});
        baseless = await restoreMembers(next,reader,[...new Set([...saved.keys(),...acknowledgedHashes.keys()])].filter(member).map(asHeld));
        for (const {id,path,disk,record} of [...conflicts.values()]) if (disk && member(id))
          await next.run("restore",{record,ref:{...member(id),path},install:false});
      });
      if (lost) throw baseless.size ? Object.assign(Error(unread([...baseless].map(id => ({name:member(id).name ?? id,reason:lost.message}))),{cause:lost}),{code:lost.code}) : lost;
      if (baseless.size) oweRead();
      return baseless;
    }
    // A member the project worker has no saved cursor for: never read here, or changed on disk while the worker restarted.
    const lacksCursor = id => baseless.has(id) || !hashOf(id);
    const whole = row => baseless.has(row.id) && !row.deleted && !row.owner && owners.has(row.id) ?
      {...row,...newOwner(owners.get(row.id),row.kind),seq:row.seq,tableCells:undefined} : row;
    // Deleted rows with no saved cursor in the worker are left out by ID. For a full design snapshot (designFiles),
    // includeDirtyDefs also omits dirty-deleted unread-listed library definitions that unsavedRows() excluded from rows.
    function omittedFor(rows, includeDirtyDefs = false) {
      const ids = new Set(rows.filter(row => row.deleted && lacksCursor(row.id)).map(row => row.id));
      if (includeDirtyDefs) for (const row of dirty.values()) if (removesDefinition(row) && unreadListed(row.id)) ids.add(row.id);
      return [...ids];
    }
    // Watched files and explicit choices share a reversible worker commit.
    // Publish synchronously after the reply, or restore the old cursors. The
    // outer lease still guards saves and refreshes, but owns no read token.
    async function diskRead({read,lease}, stage) {
      const readToken = ++nextRead, incoming = new Map();
      let accept = false;
      async function finish(value, conflict, publish) {
        if (!conflict) {
          for (const key of incoming.keys()) if (ownerHere(key)) incoming.delete(key);
          incoming.set(value.id,value);
        }
        await worker.run("finishRead",{readToken,installed:conflict ? [] : [...incoming.keys()],conflict,review:true});
        accept = publish(incoming);
      }
      try { await stage({read,lease,readToken,incoming},finish); }
      finally { if (!closed) await worker.run("settleRead",{readToken,accept}); }
    }
    // The active sheet and its dependencies may arrive before earlier manifest members.
    // Insert only the incoming owner, leaving all already loaded and edited owners in place.
    function insertion(list, id) {
      const position = positions.get(id) ?? Infinity;
      let low = 0, high = list.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if ((positions.get(list[mid].id) ?? Infinity) <= position) low = mid + 1;
        else high = mid;
      }
      return low;
    }
    // What stays of a read beside the project: not the owner as it was read, or the design is held twice once it was edited.
    const cursorOf = result => ({...result,owner:undefined});
    function install(result, isExternal = false, batch = false) {
      const began = stamp();
      const list = result.kind === "block" ? project.layoutBlocks || [] : listOf(project,result.kind);
      // An editor can replace an owner outright. Restore the object in the
      // live design, not the instance first read from the folder.
      const live = list.find(item => item.id === result.id), old = isExternal ? live : ownerHere(result.id);
      // What a read brings back is no longer deleted here.
      if (dirty.deleted(result.id)) { dirty.delete(result.id); conflicts.delete(result.id); }
      // The editor made or placed it before this read: its copy, edits included, is the project's.
      if (live && !old) { owners.set(result.id, live); saved.set(result.id, cursorOf(result)); return live; }
      const at = old ? -1 : insertion(list, result.id);
      const followed = follow(result.owner);
      const owner = o.install?.({result,old,list,at,project,external:isExternal,batch}) || result.owner;
      if (!o.install) {
        const previous = old ? list.indexOf(old) : -1;
        if (previous >= 0) list[previous] = owner; else list.splice(old ? list.length : at,0,owner);
        if (result.kind === "block") project.layoutBlocks = list;
      }
      owners.set(result.id, owner); saved.set(result.id, {...cursorOf(result),followed}); baseless.delete(result.id);
      if (owner.kind === "pcb") WaffleLayers.signed.reads(owner, project);
      if (result.formatDiagnostic) notify("diagnostic",{id:result.id,path:result.path,message:result.formatDiagnostic});
      if (hydrationSlices.length < 2048) hydrationSlices.push(stamp()-began);
      return owner;
    }
    function sameAsset(a,b) {return a?.sha256 === b?.sha256 && a?.byteLength === b?.byteLength && a?.mediaType === b?.mediaType;}
    async function readAssetWith(reader, ownerId, asset, signal, purpose, assetToken, known = true) {
      if (!asset || !sha.test(asset.sha256) || !Number.isSafeInteger(asset.byteLength) || asset.byteLength < 0) throw Error("Invalid attachment reference.");
      const key = ownerId + "/" + asset.sha256 + "/" + (assetToken || "");
      const pending = assetLoads.get(key);
      if (known && !assetToken && assets.has(asset.sha256)) {
        const cached = assets.get(asset.sha256);
        if (sameAsset(cached.assetRef,asset)) return cached;
      }
      if (pending) return pending;
      const job = (async () => {
        const path = "assets/" + asset.sha256;
        let record;
        if (host.folderReadAsset) {
          if (asset.byteLength > 256 * 1024 * 1024) throw Error("This attachment exceeds the folder reader's size limit.");
          const bytes = new Uint8Array(asset.byteLength), maxRange = 1024 * 1024;
          let offset = 0;
          do {
            check(signal); check(readAbort.signal);
            const length = Math.max(1,Math.min(maxRange,bytes.length-offset));
            const chunk = await host.folderReadAsset({grant,lease:reader.lease,ownerId,assetRef:asset,purpose,offset,length,assetToken});
            const binary = globalThis.WaffleBase64.decode(chunk.data);
            if (chunk.offset !== offset || binary.length !== Math.min(length,bytes.length-offset) || chunk.eof !== (offset+binary.length === bytes.length))
              throw Error("The attachment reader returned an invalid range.");
            bytes.set(binary,offset); offset += binary.length;
          } while (offset < bytes.length);
          record = {path,bytes};
          if (readTrace.length < (o.traceLimit || 2048)) readTrace.push({path,purpose,bytes:bytes.length,at:stamp(),beforePresentation:!firstPresented});
        } else {
          [record] = await reader.read([path], {signal,purpose});
        }
        const value = await worker.run("asset", {record, asset, persisted:!assetToken});
        check(signal); check(readAbort.signal);
        if (!assetToken && value.bytes.byteLength <= 16 * 1024 * 1024) {
          let total = value.bytes.byteLength;
          for (const entry of assets.values()) total += entry.bytes.byteLength;
          while (total > 32 * 1024 * 1024 && assets.size) {
            const oldest = assets.keys().next().value;
            total -= assets.get(oldest).bytes.byteLength; assets.delete(oldest);
          }
          assets.set(asset.sha256, value);
        }
        return value;
      })();
      assetLoads.set(key, job);
      try { return await job; } finally { if (assetLoads.get(key) === job) assetLoads.delete(key); }
    }
    // A window that kept its draft (switchedAway) does not open a member it has not read: the folder's file is
    // another draft's now, and would show under this draft's label.
    function checkDraftKept(reader, id) {
      if (reader.incoming || !switchedAway) return;
      if (switchedAway.pending) throw Error(switchedAway.pending);
      throw Error((member(id)?.name ?? "This document") + " was not opened in this window before another window changed the project, so it can't be shown as part of Rev " +
        switchedAway.here + ". Use Save a copy to keep your edits, then open the project again.");
    }
    // Installs the definitions that exist, then refuses with the ones that do not (not listed and not in this window's
    // library, or listed with no file): {code:"missing-definition", ids}.
    async function loadDefinitions(reader, ids, purpose, signal) {
      const refs = [], missing = [], index = reader.members || membership;
      const definition = id => reader.incoming?.get(id)?.owner || ownerHere(id);
      for (const id of new Set(ids)) {
        if (definition(id)) continue;
        const ref = index.get(id);
        if (ref?.kind === "library" && !ref.unlisted) refs.push(ref);
        else if (reader.members || !project.library.some(d => d.id === id)) missing.push(id);
      }
      if (refs.length) checkDraftKept(reader, refs[0].id);
      for (let offset = 0; offset < refs.length; offset += 16) {
        const listed = refs.slice(offset,offset+16), files = await reader.read(listed.map(r => r.path),{purpose,signal,optional:true,member:true});
        const group = [], records = [];
        listed.forEach((ref,i) => { if (files[i]) { group.push(ref); records.push(files[i]); } else missing.push(ref.id); });
        if (!group.length) continue;
        const results = await worker.run("owners",{records,refs:group,stage:!!reader.members,readToken:reader.readToken});
        check(signal); check(readAbort.signal);
        if (reader.incoming) {
          for (const result of results) reader.incoming.set(result.id,result);
          continue;
        }
        const apply = () => {
          for (const result of results) if (!ownerHere(result.id)) {
            install(result,false,true);
            reader.accepted(result.id);
          }
        };
        // ids: the definitions the batch installs, for the undo journal.
        if (o.installDefinitions) o.installDefinitions(project,apply,results.map(result => result.id)); else apply();
      }
      // An old derived footprint can have an unplaced original. Open only
      // that saved dependency, before first paint, so the reader can verify
      // the derivation. The saved mirror remains usable without its source.
      const sourceId=globalThis.Waffle?.retainedMirrorSource;
      if(purpose!=="mirror-source" && sourceId){
        const needed=new Set(ids.map(id=>sourceId(definition(id))).filter(id=>id && !definition(id) && index.get(id)?.kind==="library"));
        for(const id of needed){
          try { await loadDefinitions(reader,[id],"mirror-source",signal); }
          catch { check(signal); check(readAbort.signal); }
        }
      }
      if (missing.length) throw Object.assign(Error(missing.map(id => index.get(id)?.kind === "library" ?
        index.get(id).path + " is missing from the project folder" : "No library definition " + id + " is listed in the project").join("; ") + "."),
        {code:"missing-definition", ids:missing});
    }
    // A member's definitions: those that exist are installed; a missing one is refused by the parts that use it.
    async function loadMemberDefinitions(reader, value, signal) {
      try { await loadDefinitions(reader, value.deps.definitions, "definition", signal); }
      catch (error) {
        if (error.code !== "missing-definition") throw error;
        throw Object.assign(Error(missingParts(value, error.ids)), {code:error.code, path:value.path});
      }
    }
    // A member's parts whose definitions are missing, by part: "R1, R2 use std-r".
    function missingParts(value, ids) {
      const users = new Map(ids.map(id => [id, []]));
      for (const item of value.owner?.items || []) users.get(item.def)?.push(item.ref || item.id);
      return [...users].map(([id, refs]) => (refs.length ? refs.join(", ") + (refs.length > 1 ? " use " : " uses ") : "") +
        "library definition " + id + ", which is missing from the project folder").join("; ") + ".";
    }
    // Everything a member read from disk needs before it is installed: its library definitions, a
    // drawing's or panel's documents, its fonts and the host's preparation. The first open, a change
    // made outside Waffle and a conflict choice all go through here, so a placed part never paints,
    // checks or prints without its definition.
    async function prepareRead(reader, value, purpose, signal, seen) {
      try { await loadMemberDefinitions(reader, value, signal); }
      catch (error) {
        check(signal);
        // (A change on disk is not taken in when reading what it needs lost the worker.)
        if (!tolerant.has(purpose) || purpose === "disk" && error.code === "worker-stopped") throw error;
        notify("diagnostic",{id:value.id,path:error.path || value.path,message:located(error,value.path)});
      }
      if (value.kind === "drawing" || value.kind === "panel")
        for (const dependency of value.deps.documents) await hydrateWithin(reader, dependency, "view", signal, seen);
      for (const asset of value.deps.assets) if (/^font\//.test(asset.mediaType)) {
        try { await readAssetWith(reader,value.id,asset,signal,"font"); }
        catch (e) { check(signal); notify("diagnostic", {id:value.id, path: "assets/" + asset.sha256, message: located(e, "assets/" + asset.sha256)}); }
      }
      await o.prepareOwner?.(value.owner);
      check(signal); check(readAbort.signal);
    }
    async function hydrateWithin(reader, id, purpose, signal, seen = new Set()) {
      check(signal); check(readAbort.signal);
      if (reader.incoming?.has(id)) return reader.incoming.get(id).owner;
      if (!owners.has(id)) checkDraftKept(reader, id);
      if (owners.has(id)) {
        if (!tolerant.has(purpose)) {
          const loaded = saved.get(id);
          if (member(id)?.missing) throw Object.assign(Error(member(id).path + " is missing from the project folder."), {path:member(id).path});
          if (loaded) await loadMemberDefinitions(reader,{...loaded,owner:owners.get(id),deps:{...loaded.deps,definitions:neededDefinitions(id)}},signal);
        }
        return owners.get(id);
      }
      // A live document already waiting for outside-change review keeps its conflict until resolved.
      if (!reader.incoming && conflicts.has(id)) {
        const live = project.documents.find(d => d.id === id);
        if (live) return live;
      }
      if (seen.has(id)) return null;
      const ref = (reader.members || membership).get(id);
      if (!ref) throw Error("The project has no member with ID " + id + ".");
      seen.add(id);
      const [record] = await reader.read([ref.path], {signal, purpose, member:true});
      const value = await worker.run("owner", {record, ref, stage:!!reader.members, readToken:reader.readToken});
      check(signal); check(readAbort.signal);
      await prepareRead(reader, value, purpose, signal, seen);
      if (reader.incoming) {
        reader.incoming.set(id,value);
        return value.owner;
      }
      // Another read (a closure, a navigation) installed it meanwhile: that owner, perhaps already edited, stays.
      if (owners.has(id)) return owners.get(id);
      // The manifest stopped listing it meanwhile (removed outside Waffle): it is not installed.
      if (!member(id)) throw stopped();
      const owner = install(value);
      delete ref.missing;
      const announce = !closureRequests || ["navigation","view","visible"].includes(purpose);
      reader.accepted(id,announce && {id,kind:ref.kind,purpose});
      return owner;
    }
    function ensureDocument(id, {purpose = "navigation", signal} = {}) {
      if (owners.has(id)) return Promise.resolve(owners.get(id));
      const existing = loads.get(id);
      if (existing && !existing.signal?.aborted) return existing.promise;
      const entry = {signal};
      entry.promise = withLease({signal, purpose, hydrate:true}, reader => hydrateWithin(reader, id, purpose, signal)).finally(() => {
        if (loads.get(id) === entry) loads.delete(id);
      });
      loads.set(id, entry);
      return entry.promise;
    }
    async function workspaceDocuments(id) {
      const loaded = new Map();
      async function visit(id) {
        if (loaded.has(id) || dirty.deleted(id)) return;
        const doc = project.documents.find(row => row.id === id) ?? await ensureDocument(id,{purpose:"view"});
        if (!docs.has(doc?.kind)) return;
        loaded.set(id, doc);
        if (doc.kind !== "drawing" && doc.kind !== "panel") return;
        const deps = dirty.has(id) ? await worker.run("workspaceReferences", {owner:doc,
          documents:project.documents.map(({id,kind}) => ({id,kind}))}) : saved.get(id)?.deps.documents;
        for (const dependency of deps || []) await visit(dependency);
      }
      await visit(id);
      return [...loaded.values()];
    }
    async function requireClosure({purpose = "project",signal,saved:fromDisk = false,lease,assets:withAssets = true,only} = {}) {
      if (fromDisk) {
        if (lease && lease.grant !== grant) throw Error("This project snapshot belongs to another folder.");
        return savedClosure({purpose,signal,lease,full:withAssets});
      }
      const failures = [];
      cancelBackground(); closureRequests++;
      try {
        await withLease({signal,purpose,hydrate:true},async reader => {
          const roots = only ? [...new Set(only)].map(id => {
            const ref = member(id);
            if (!ref) throw Error("The project has no member with ID " + id + ".");
            return ref;
          }) : closureRoots(purpose);
          const libraries = [];
          for (const ref of roots) {
            if (ref.kind === "library") {libraries.push(ref.id);continue;}
            check(signal);
            try {await hydrateWithin(reader,ref.id,purpose,signal);}
            catch (error) {check(signal);failures.push(located(error,ref.path));}
          }
          try {await loadDefinitions(reader,libraries,"definition",signal);}
          catch (error) {check(signal);failures.push(located(error));}
        });
        if (failures.length) throw Error("The project is incomplete. " + failures.join("; "));
        notify("loaded",{kind:"project",purpose:"closure"});
        return project;
      } finally {closureRequests--;schedule();}
    }
    // One folder-worker job over the saved manifest, cancelled with the caller or the folder's reads.
    function savedJob({purpose,signal,lease},body) {
      const gather = async reader => {
        check(signal); check(readAbort.signal);
        const job = (o.workerFactory || workerIO)();
        let running = true;
        const stop = () => { if (running) { running = false; job.close(); } };
        signal?.addEventListener("abort",stop);
        readAbort.signal.addEventListener("abort",stop);
        try {
          const [record] = await reader.read([manifestPath], {signal, purpose});
          const result = await body(reader,job,record);
          check(signal); check(readAbort.signal);
          return result;
        } finally {
          signal?.removeEventListener("abort",stop);
          readAbort.signal.removeEventListener("abort",stop);
          stop();
        }
      };
      return lease ? gather(lease) : withLease({signal, purpose}, gather);
    }
    async function savedClosure({purpose,signal,lease,full = true,verifyOnly = false,localSources = false} = {}) {
      return savedJob({purpose,signal,lease},async (reader,job,record) => {
        const logical = verifyOnly ? null : new Map([[manifestPath,record]]);
        const proveModels = !!(verifyOnly && reader.readModelProofs);
        async function read(path,ref) {
          check(signal);
          let data = logical?.get(path);
          if (!data) {
            if (localSources && ref.kind === "source") {
              [data] = await reader.read([path],{signal,purpose,optional:!!ref.git});
              if (!data) throw Error("A retained original has no local copy: " + path + ". Use File › Save as Zip and open the extracted project to include the original from Git history.");
            } else if (ref.kind === "source" && host.folderReadImportSource && !ref.guessed) {
              data = await host.folderReadImportSource({grant,lease:reader.lease,bindingPath:ref.bindingPath,inputId:ref.inputId});
              data = {...data,path};
            } else [data] = await reader.read([path],{signal,purpose,optional:!!ref.guessed});
            if (data != null) logical?.set(path,data);
          }
          return data;
        }
        async function readBatch(paths,refs) {
          const models = proveModels && refs?.filter(ref=>ref.kind === "model");
          if (models?.length) {
            const bodies = refs.filter(ref=>ref.kind !== "model").map(ref=>ref.path);
            const files = bodies.length ? await reader.readBatch(bodies,{signal,purpose}) : [];
            // Seven maximum-size gzip bodies fit under the host's 256 MiB read cap.
            for (let start = 0; start < models.length; start += 7)
              files.push(...await reader.readModelProofs(models.slice(start,start+7),{signal,purpose}));
            const byPath = new Map(files.map(f=>[f.path,f]));
            return paths.map(path=>byPath.get(path));
          }
          const files = await reader.readBatch(paths,{signal,purpose});
          if (logical) for (const [index,path] of paths.entries()) logical.set(path,files[index]);
          return files;
        }
        const result = await job.run("closure",{record,full,verifyOnly,proveModels},read,readBatch);
        check(signal); check(readAbort.signal);
        if (verifyOnly) return result.sha256;
        return {project:result.project,version:result.sha256,manifestPath,members:[...logical.values()]};
      });
    }
    // The import records this project opens without, told at open (folder-project-ui.js), probed in the worker.
    // readBatch: the records together may pass a host's limit on one read.
    const probeImportRecords = lease => savedJob({purpose:"import records",lease},async (reader,job) => {
      const refs = retainedImportIndexes(), files = await reader.readBatch(refs.map(ref => ref.path),{purpose:"import records"});
      return job.run("probeRecords",{records:refs.map((ref,i) => ({ref,file:files[i]}))});
    });
    const verifySavedVersion = ({purpose = "project verification",signal,localSources} = {}) => savedClosure({purpose,signal,localSources,verifyOnly:true});
    // A browser project's saved closure, verified and packed in the folder worker: {name, bytes, snapshotId}.
    async function archiveSaved({signal,snapshotId} = {}) {
      if (!folder.temporary) throw Error("A browser project is required for this ZIP download.");
      const purpose = "project ZIP", ignore = globalThis.WaffleImportSidecars.IGNORE;
      return savedJob({purpose,signal},(reader,job,record) =>
        job.run("archiveSaved",{record,snapshotId,strictModels:!!globalThis.WaffleFormat2Models},
          async path => (await reader.read([path],{signal,purpose,optional:path === ignore}))[0],
          paths => reader.readBatch(paths,{signal,purpose})));
    }
    function cancelBackground() {
      if (idle !== undefined) {
        if (globalThis.WaffleIdle) WaffleIdle.cancel(idle); else clearTimeout(idle);
        idle = undefined;
      }
      background?.abort(); background = null;
    }
    let parked = false, parkedDraftError = false, pendingJournalConflict = null, pendingSeal = false;
    function setParked(on) {
      const next = !!on;
      if (parked === next) return;
      parked = next;
      if (parked) {
        cancelBackground(); foreground?.abort();
        parkedDraftError = !!drafts?.metrics().error;
        if (parkedDraftError) notify("draft-error",{message:null,parked:true});
        return;
      }
      if (pendingJournalConflict) {
        const st = pendingJournalConflict; pendingJournalConflict = null;
        notify("diagnostic",{message:"Saved, external conflict. The durable changes were retained for recovery."});
        notify("journal-conflict",st);
      } else if (changedPaths.size || overflow) {
        const paths = [...changedPaths], all = overflow;
        changedPaths.clear(); overflow = false;
        synchronizeUnattended(paths,all);
      }
      // The window shows this project again: its conflicts are told again, as the same details, so the prompt
      // owner (folder-project-ui.js) asks only about those it has no prompt open for.
      // A disk read can finish after parking. Only this project's restored journal can be sealed.
      const read = pendingSeal;
      pendingSeal = false;
      notify("outside",{notice:"",edited:[],conflicts:[...conflicts.values()],...(read ? {read:true} : {})});
      const draftError = drafts?.metrics().error || null;
      if (draftError || parkedDraftError) notify("draft-error",{message:draftError,unparked:true});
      parkedDraftError = false;
      schedule();
    }
    function schedule() {
      if (closed || parked || paused() || !firstPresented || idle !== undefined || background || closureRequests) return;
      const next = nextDocument();
      if (!next) return;
      const run = () => {
        idle = undefined;
        idleCallbacks++;
        if (closed || paused()) return;
        const op = background = new AbortController();
        ensureDocument(next.id, {purpose: "idle", signal: op.signal}).catch(e => {
          if (e.name !== "AbortError") { next.missing = true; notify("diagnostic", {id: next.id, path: e.path || next.path, message: located(e, next.path)}); }
        }).finally(() => { if (background === op) background = null; schedule(); });
      };
      idle = globalThis.WaffleIdle?.idle ? WaffleIdle.idle(run) : setTimeout(run, 32);
    }
    function focus(id) {
      if (id !== activeDoc) { activeDoc = id; generation++; foreground?.abort(); cancelBackground(); }
    }
    async function activate(id, options = {}) {
      const was = activeDoc;
      focus(id);
      const at = generation;
      const running = foreground = new AbortController();
      const abort = () => running.abort();
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener("abort",abort,{once:true});
      try {
        const owner = await ensureDocument(id,{...options,signal:running.signal});
        if (at !== generation || closed) throw stopped();
        return owner;
      } catch (e) {
        if (at === generation && !closed) focus(was);
        throw e;
      } finally {
        options.signal?.removeEventListener("abort",abort);
        if (foreground === running) foreground = null;
      }
    }
    function presented(id) {
      if (id !== activeDoc || closed) return;
      firstPresented = true; presentedGeneration = generation;
      schedule();
    }
    function setView(state, {strict = false} = {}) {
      local = {...local, ...state, activeDocument: state?.activeDocument ?? activeDoc};
      viewVersion++;
      if (!host.folderLocalState) return strict ? Promise.reject(Error("The host cannot save this workspace.")) : Promise.resolve();
      const job = viewWrite ||= (async () => {
        let version;
        do {
          await writeQueue;
          await Promise.all(readers);
          if (closed) return;
          version = viewVersion;
          await host.folderLocalState({grant,localState:local});
        } while (version !== viewVersion);
      })().finally(() => {viewWrite = null;});
      return strict ? job.then(()=>{if (closed) throw stopped();}) : job.catch(error => {if (!readOnly) notify("diagnostic",{message:error.message});});
    }
    function record(changes, {atomic = false, restored = false} = {}) {
      if (closed || readOnly) return;
      const copyStructure = change => nativeCopies.has(change.id) && (change.deleted || change.owner && dirty.deleted(change.id));
      const blocked = changes.find(change => (saved.get(change.id)?.readOnly || nativeCopies.has(change.id) && member(change.id)) && !copyStructure(change));
      if (blocked) {
        const owner = saved.get(blocked.id);
        notify("diagnostic",{id:blocked.id,path:owner.path,
          message:owner.formatDiagnostic || "This document requires a newer Waffle version and is read-only."});
        return;
      }
      // An owner that comes back whole is another object than the one read here, once its draft was left and opened again.
      const whole = new Set(changes.filter(change => change.owner && owners.has(change.id)).map(change => change.id));
      if (whole.size) for (const d of listsOf(project).flat()) if (whole.has(d.id)) owners.set(d.id,d);
      const group = atomic && changes.length > 1 ? dirty.next() : null;
      if (group) {
        const joined = new Set(changes.map(change =>
          change.kind === "project" ? sharedEdit?.group : dirty.get(change.id)?.group).filter(Boolean));
        for (const [id,row] of dirty) if (joined.has(row.group)) dirty.set(id,{...row,group});
        if (joined.has(sharedEdit?.group)) sharedEdit = {...sharedEdit,group};
      }
      for (const change of changes) {
        if (change.kind === "project") {
          sharedEdit = {value:change.settings,seq:dirty.next(),group:group ?? sharedEdit?.group};
          continue;
        }
        const prior = dirty.get(change.id);
        // An edit Undo replays on a document removed outside Waffle: it is in no folder file and no added document.
        if (docs.has(change.kind) && !member(change.id) && !prior?.owner && !change.owner && !change.deleted) continue;
        // A whole owner, or its removal, replaces the edits before it: they can be another draft's.
        const kept = change.owner || change.deleted ? undefined : prior;
        const put = new Map(kept?.put), remove = new Set(kept?.remove);
        let placed = change.placed || kept?.placed;
        const tableCells=new Map(kept?.tableCells), proofs=new Map(change.tableCells?.map(edit=>[edit.index,edit]));
        const baseline=saved.get(change.id), sha256=baseline?.sha256;
        for (const id of change.remove || []) { put.delete(id); remove.add(id); tableCells.delete(id); }
        for (const [index,item] of (change.put || []).entries()) {
          const proof=proofs.get(index), id=proof?.id ?? (typeof item === "string" ? JSON.parse(item).id : item.id);
          if(proof && sha256 && !prior?.owner && !change.owner && !change.deleted && !remove.has(id)){
            const previous=tableCells.get(id),equal=globalThis.WaffleTableData?.equal;
            const chained=!pendingSave && previous?.sha256===sha256 &&
              (previous.edit.after||previous.edit.before)?.id===(proof.after||proof.before)?.id &&
              equal?.(previous.edit.after,proof.before);
            if(chained && equal(previous.edit.before,proof.after)){put.delete(id);tableCells.delete(id);continue;}
            if(chained || !put.has(id)){
              tableCells.set(id,{edit:{id,before:chained?previous.edit.before:proof.before,after:proof.after},sha256});
            }else tableCells.delete(id);
          } else tableCells.delete(id);
          if (remove.delete(id)) placed = true;
          put.set(id, item);
        }
        const version = dirty.next(), next = {...kept,...change,put,remove,tableCells,placed,
          moved:change.moved || prior?.moved || prior?.deleted && !change.deleted,seq:version,group:group ?? prior?.group};
        if (!member(change.id) && change.deleted || member(change.id) && nativeCopies.has(change.id) && prior?.deleted && !change.deleted ||
            !put.size && !remove.size && !next.owner && !next.settings && !next.name && !next.deleted)
          dirty.done(change.id);
        else dirty.set(change.id, next);
        if (restored && !pendingSave && baseline && docs.has(change.kind) && dirty.get(change.id)===next) {
          const change={...next,runs:runsOf(next)};
          worker.run("matchesSaved",{change:captureChange(change,true)}).catch(error=>{
            if(!staleTableEdit(error))throw error;
            return worker.run("matchesSaved",{change:captureChange(change)});
          }).then(equal => {
            if (!equal || closed || pendingSave || dirty.get(change.id) !== next || saved.get(change.id) !== baseline) return;
            dirty.done(change.id); notify("dirty");
          }, () => {});
        }
      }
      notify("dirty");
    }
    async function prepareNativeCopy(owner,kind,bytes,proof,reader) {
      if (closed || readOnly || folder.standalone) throw Error("Open an editable Waffle project folder to add this file.");
      const validate = async lease => worker.run("validateNativeCopy",{id:owner.id,kind,bytes,name:owner.name},
        async (path,optional) => (await lease.read([path],{purpose:"add read-only document",optional:optional === true}))[0]);
      const result = await (reader ? validate(reader) : withLease({purpose:"add read-only document"},validate));
      const ids = new Set(result.ids);
      const owned = listsOf(project).flat();
      const duplicate = owned.some(doc => ids.has(doc.id) || doc.items?.some(item => ids.has(item.id)));
      const pathKey = name => name.normalize("NFC").toUpperCase().toLowerCase();
      if (closed || duplicate || nativeCopies.has(owner.id) ||
          owned.some(doc => doc.kind === kind && pathKey(doc.name) === pathKey(owner.name)) ||
          [...nativeCopies.values()].some(row => row.ids.some(id => ids.has(id)) || pathKey(row.path) === pathKey(result.path)))
        throw Error("This read-only file collides with a document already in the project.");
      const raw = {...result,bytes,proof};
      return () => {
        nativeCopies.set(owner.id,raw);
        return () => { if (nativeCopies.get(owner.id) === raw) nativeCopies.delete(owner.id); };
      };
    }
    function stageAttachment({ownerId, assetRef, assetToken}) {
      if (readOnly || closed || !ownerId || !assetRef || !sha.test(assetRef.sha256) || !assetToken) throw Error("The attachment could not be added to this owner.");
      const key = ownerId + "/" + assetRef.sha256;
      const prior = staged.get(key);
      if (prior && sameAsset(prior.assetRef,assetRef)) {
        if (prior.assetToken !== assetToken) host.folderDropAsset?.({grant,assetToken})?.catch?.(() => {}); // silent: best-effort-cleanup
      } else staged.set(key, {ownerId, assetRef, assetToken});
      if (dirty.has(ownerId) || ownerId === project.id && sharedEdit) drafts?.changed();
      return {...assetRef};
    }
    // The bytes of an image or a 3D model that only this window holds (revision-store.js revisionAssets), if it does: a
    // draft parked and opened again names it before any save has written its file.
    function heldBytes(ref) {
      const held = Object.entries(project.revisionAssets || {}).find(([path]) => path.includes(ref?.sha256));
      return held && globalThis.WaffleBase64.decode(held[1].data);
    }
    // An owner made or changed since it was read names files its saved record does not list.
    const names = (value, ref) => !!value && typeof value === "object" && (sameAsset(value,ref) || Object.values(value).some(v => names(v,ref)));
    async function readAsset({ownerId, assetRef, assetToken, purpose = "render", signal}) {
      const bytes = !assetToken && heldBytes(assetRef);
      if (bytes) return {bytes, assetRef};
      return withLease({signal,purpose},reader => {
        const known = saved.get(ownerId)?.deps.assets.some(a => sameAsset(a,assetRef));
        const pending = staged.get(ownerId + "/" + assetRef?.sha256);
        // (Merged with the folder's version, a document counts as naming it before its file is written.)
        const token = assetToken || (pending && sameAsset(pending.assetRef,assetRef) ? pending.assetToken : undefined);
        if (!token && !known && !host.folderReadAsset && !names(document(ownerId),assetRef)) throw Error("This owner has no verified reference to the attachment.");
        if (token && !host.folderReadAsset) throw Error("This host cannot read a staged attachment.");
        return readAssetWith(reader,ownerId,assetRef,signal,purpose,token,known);
      });
    }
    async function readModel({ownerId, modelRef, signal}) {
      const purpose = "3D model", held = heldBytes(modelRef);
      if (held) return held;
      return withLease({signal,purpose},async reader => {
        const ref = saved.get(ownerId)?.deps.assets.find(asset => sameAsset(asset,modelRef)) ||
          names(project.library.find(d => d.id === ownerId) || document(ownerId),modelRef) && modelRef;
        if (!ref) throw Error("This owner has no verified reference to the STEP model.");
        const {bytes} = await worker.run("readModel",{modelRef:ref},async path => (await reader.read([path],{signal,purpose}))[0]);
        check(signal); check(readAbort.signal);
        return bytes;
      });
    }
    function releaseAsset({assetToken}) {
      if ([...staged.values()].some(asset => asset.assetToken === assetToken)) return;
      return host.folderDropAsset?.({grant,assetToken});
    }
    // A parked draft may have the same document IDs as the saved design.
    function savedReview() {
      const state = draftState(project);
      return () => !closed && !switchedAway && !unsavedHere() && sameState(state,draftState(project));
    }
    function documentReview(id) {
      const row = dirty.get(id), conflict = conflicts.get(id), current = savedReview();
      const check = () => {
        if (!current() || dirty.get(id) !== row || conflicts.get(id) !== conflict)
          throw Error("This document changed during review. Open the comparison again.");
      };
      return {row,conflict,current,check};
    }
    // The settings' unsaved edit is given up: UnsavedEdits.delete for the project itself.
    function giveUpSettings() {
      if (sharedEdit) dirty.discard(project.id);
      sharedEdit = null;
    }
    // A discard takes its place in the write queue, as a save does. A save queued before it writes the edits first, and
    // the discard then refuses (the document changed during review). A save started while it waits picked its rows
    // before the discard and is queued after it: it writes none of the discarded edits (save).
    async function discardDocument(id,apply) {
      const {row,conflict,current,check} = documentReview(id);
      let useDisk = false;
      const discarding = writeQueue.then(async () => {
        if (!current()) return null;
        // (Nothing left to discard, unless a save queued first wrote these edits: check refuses then.)
        if (!dirty.has(id) && !(savedSequences.get(id) >= row?.seq)) return true;
        check();
        if (conflict?.disk) { useDisk = true; return; }
        const result = await worker.run("savedOwner",{id});
        if (!current()) return null;
        check();
        const followed = result && follow(result.owner);
        if (!result || !apply(result.owner)) return false;
        dirty.discard(id); saved.set(id,{...saved.get(id),followed});
        notify("dirty");
        return true;
      });
      writeQueue = Promise.allSettled([discarding]);
      const discarded = await discarding;
      // (The disk version comes through the outside-change review, which queues its own read.)
      return useDisk ? resolveConflict(id,"disk") : discarded;
    }
    let indexedMembership, retainedIndexes = [];
    function retainedImportIndexes() {
      if (indexedMembership !== membership) {
        retainedIndexes = [...membership.values()].filter(r => r.kind === "import-index");
        indexedMembership = membership;
      }
      return retainedIndexes;
    }
    const importIndexes = () => retainedImportIndexes().slice();
    function markSidecarsDirty() {
      if (readOnly) return;
      const first = !sidecarsDirty;
      sidecarsDirty = dirty.next(); notify("dirty");
      if (first && drafts) notify("diagnostic",{message:"Private drafts keep edited documents and settings. Save to keep pending import reports with them."});
    }
    function takeSidecars(signal) {
      return withLease({signal,purpose:"import reports",duringWrite:true}, reader => {
        const read = async path => (await reader.read([path],{signal,optional:true}))[0];
        return o.prepareSidecars({grant,prior:importIndexes(),read,signal});
      });
    }
    function captureChange(row, compact=false) {
      const copy = nativeCopies.get(row.id), {tableCells,...change}=row;
      const put=[],edits=[],tableBase=saved.get(row.id)?.sha256;
      const eligible=compact && tableBase && !row.owner && !row.deleted && !copy;
      for(const [id,item] of row.put){
        const certified=eligible && tableCells?.get(id);
        if(certified && certified.sha256===tableBase)edits.push(certified.edit);
        else put.push(item?.tableJSON?item.tableJSON():item);
      }
      // (The 3D models the editor holds once for the project, library-store.js hoist: those named here go with it.)
      const models=Object.entries(project.blobs || {}), text=models.length ? JSON.stringify([row.owner,put]) : "";
      const blobs=Object.fromEntries(models.filter(([sha256])=>text.includes(sha256)));
      const layerSpellings=!row.settings && WaffleLayers.spellingsOf(owners.get(row.id),row.put.keys());
      return {...change,put,remove:[...row.remove],...(models.length && {blobs}),...(layerSpellings && {layerSpellings}),...(edits.length?{tableCells:edits,tableBase}:{}),
        ...(copy && {nativeCopy:copy.bytes,copyProof:copy.proof})};
    };
    async function copyStandalone() {
      const target = folder.standalone;
      if (!target) throw Error("Select a standalone Waffle document first.");
      return withLease({purpose:"save a document copy"},async reader => {
        const [base] = await reader.read([target.path]);
        const [changes] = withPrior(writtenRows().filter(row => row.id === target.id),{others:false});
        if (!changes) return base.bytes;
        if (conflicts.has(target.id)) throw Error("Resolve the changed file before saving a copy.");
        const plan = await worker.run("plan",{changes:[captureChange(changes)],attachments:[]});
        try {
          if (!plan.plan.length) return base.bytes;
          const [edit] = plan.plan;
          if (plan.plan.length !== 1 || edit.path !== target.path || edit.remove)
            throw Error("This change needs a Waffle project folder.");
          return WaffleBrowserProject.payload(edit,{...base,length:base.bytes.byteLength});
        } finally { await worker.run("aborted",{token:plan.token}); }
      });
    }
    const savedCopper = new WeakMap();
    let cachedLibrary, cachedDefs;
    function libraryDefs() {
      const lib = project.library;
      if (cachedDefs && cachedLibrary && cachedLibrary.length === lib.length && cachedLibrary.every((d, i) => d === lib[i])) return cachedDefs;
      cachedLibrary = lib.slice();
      cachedDefs = new Map(lib.map(def => [def.id, def]));
      return cachedDefs;
    }
    // Snapshot a poured region without JSON-stringifying its Base64 contour data or arc numbers (#247):
    // string data is immutable, numeric arcs copy by slice(), and only small wrapper/metadata fields clone.
    function snapshotRegion(region) {
      if (!region || typeof region !== "object") return region;
      const P = globalThis.WafflePCBPours, copper = P?.copperOf?.(region) || null;
      const held = copper && P.heldFields?.(region);
      const out = {};
      for (const key of Object.keys(region)) {
        if (held?.[key]) continue;
        const value = region[key];
        if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
        if (key === "data" && typeof value === "string") out.data = value;
        else if (key === "arcs" && Array.isArray(value)) out.arcs = value.every(x => typeof x === "number" && Number.isFinite(x)) ? value.slice() : clone(value);
        else if (value !== null && typeof value === "object") out[key] = clone(value);
        else out[key] = value;
      }
      if (copper) {
        if (held?.data) out.data = region.data;
        if (held?.arcs) out.arcs = P.copperArcs(copper).slice();
      }
      return out;
    }
    function snapshotBoardSettings(doc) {
      const {items, pcbDrawing, ...rest} = doc; void items;
      const snapshot = clone(rest);
      if (pcbDrawing) {
        const {pours, pourSignatureVersion, pourSignatures, pourBoardSignatures, ...drawingRest} = pcbDrawing;
        void pourSignatureVersion; void pourSignatures; void pourBoardSignatures;
        snapshot.pcbDrawing = clone(drawingRest);
        if (Array.isArray(pours)) snapshot.pcbDrawing.pours = pours.map(snapshotRegion);
        else if (pours !== undefined) snapshot.pcbDrawing.pours = clone(pours);
      }
      return snapshot;
    }
    function captureSavedCopper(changes) {
      const captured = new Map(), engine = globalThis.WafflePolygonPour;
      if (!engine) return captured;
      let defs;
      for (const row of changes) {
        const doc = owners.get(row.id), drawing = doc?.pcbDrawing;
        if (doc?.kind !== "pcb" || row.deleted || row.owner || drawing?.sourceFill) continue;
        const unverified = WaffleCopper.unverified(drawing);
        const stamp = [drawing?.pours,drawing?.pourSignatures,unverified,doc.sourcePourSignature];
        if (!row.settings && savedCopper.get(doc)?.every((value,i)=>value===stamp[i])) continue;
        const ids = Object.keys(drawing?.pourSignatures || {});
        if (!ids.length && !unverified?.length) continue;
        if (ids.length) defs ??= libraryDefs();
        const report = ids.length ? engine.inspectCopper(doc,defs,{project}) : null;
        const stale = new Set(report?.stale), verified = new Set(report?.verified);
        const current = ids.filter(id => verified.has(id));
        if (!current.length && !unverified?.length) continue;
        // Tie the accepted fill to this authored save before another edit can land.
        const snapshot = snapshotBoardSettings(doc);
        const pending = new Set([...(unverified || []),...ids.filter(id=>stale.has(id))]);
        if (pending.size) WaffleCopper.setUnverified(snapshot.pcbDrawing,[...pending]);
        const copperBases = current.length ? [...engine.savedBases(doc,drawing.pourSignatures,current,drawing.pourBoardSignatures)] : [];
        captured.set(doc.id,{doc,stamp,change:{settings:snapshot,copperBases}});
      }
      return captured;
    }
    // A row of a save or a snapshot with the copper accepted for it (captureSavedCopper).
    function captureWith(copper, row, compact) {
      const change = captureChange(row,compact), accepted = copper.get(row.id)?.change;
      return accepted ? {...change,...accepted,copperBases:[...accepted.copperBases,...change.copperBases || []]} : change;
    }
    // name: the copy's project name when it differs from this project's (an untitled project saved to a named folder).
    async function copyTo(manifest,signal,name) {
      outsideCause();
      // A window that kept its draft rather than follow another window's (switchedAway) follows now, its documents
      // not read taken from the folder (said in the message), so the copy holds the project as saved with this window's
      // work kept as a draft.
      if (switchedAway) {
        followAnyway = true;
        try { await synchronize([],true); } finally { followAnyway = false; }
        if (switchedAway) throw Error(switchedAway.pending || "This window's edits could not be kept as a draft, so no copy was made.");
      }
      // (A document with no saved copy in the worker is read first, as a save does: its file can be back as it was.)
      if (baseless.size) await synchronize([],true);
      // A Save under way is this window's own change: the copy starts from what it wrote.
      await writeQueue;
      const base = manifestHash, before = dirty.seq;
      let changes = withPrior(writtenRows()).map(row=>captureChange(row));
      const attachments = [...staged.values()], written = new Set(changes.map(row => row.id)), lists = movedLists(changes);
      const copySidecars = !!sidecarsDirty;
      // Even members with no edit in the plan must belong to the same saved
      // project. A watcher can change the live cursors while the copy is built.
      const checkCopy = hashes => {
        check(signal); check(readAbort.signal);
        if (base !== manifestHash || before !== dirty.seq) throw Error("The project changed while preparing the copy. Try File › Save as… again.");
        const changed = path => Error(path + " changed on disk. Review the changes in this window, then try File › Save as… again.");
        if (hashes.get(manifestPath) !== base) throw changed(manifestPath);
        for (const ref of membership.values()) {
          const hash = hashOf(ref.id);
          if (hash ? hashes.get(ref.path) !== hash : unreadListedDoc(ref.id) && dirty.has(ref.id) && hashes.has(ref.path)) {
            if (!hash && !conflicts.has(ref.id)) queueMicrotask(() => { synchronizeUnattended([ref.path], false); });
            throw changed(ref.path);
          }
        }
      };
      const {copy,copiedHashes} = await withLease({signal,purpose:"save as"},async reader => {
        const original = await savedClosure({signal,purpose:"save as",lease:reader,localSources:true});
        if (original.project.id !== project.id) throw Error("This folder now contains a different project. Restore the original folder before copying.");
        const copiedHashes = new Map(original.members.map(file => [file.path,file.sha256]));
        checkCopy(copiedHashes);
        // (What this window has read of a pack the folder has lost since goes into a new one.)
        const whole = ref => copiedHashes.get("assets/" + ref.sha256) === ref.sha256;
        const settings = name || sharedEdit || !revisionPacks.every(whole) ?
          {...(sharedEdit?.value ?? projectSettings(project)),...(name && {name})} : undefined;
        const used = definitionsOf({...original.project,...settings,documents:original.project.documents.filter(d => !written.has(d.id))});
        changes = changes.filter(row => !removesDefinition(row) || !used.has(row.id));
        const read = async path => (await reader.read([path],{signal,optional:true}))[0];
        const ignore = await read(".waffle/.gitignore");
        const sidecars = copySidecars ? await o.prepareSidecars({grant,prior:importIndexes(),read,signal}) : null;
        const stagedPlan = await worker.run("plan",{changes,attachments,lists,importIndexes:sidecars?.refs,
          ...await projectPlan(settings,{lease:reader,base,whole})});
        try {
          const plan = [];
          const reusable = new Set(stagedPlan.payloads.filter(row => copiedHashes.get(row.path) === row.sha256).map(row => row.path));
          for (const next of [...(sidecars?.plan || []),...stagedPlan.plan]) {
            if (reusable.has(next.path)) continue;
            if (!next.assetToken) { plan.push(next); continue; }
            const attached = attachments.find(a => a.assetToken === next.assetToken);
            const {bytes} = await readAssetWith(reader,attached.ownerId,attached.assetRef,signal,"save as",attached.assetToken);
            plan.push({path:next.path,expected:next.expected,bytes});
          }
          const files = [...original.members,...(ignore ? [ignore] : [])];
          const visited = new Set(files.map(file => file.path));
          for (const row of plan) visited.add(row.path);
          // An unsaved edit or revision can name a file that is in the folder with no saved member naming it.
          for (const asset of await worker.run("planBinaries",{token:stagedPlan.token})) {
            if (visited.has(asset.path)) continue;
            const [record] = await reader.read([asset.path],{signal,optional:!!asset.optional});
            if (!asset.optional) await worker.run("draftBinary",{record,asset});
            if (record) files.push(record);
          }
          if (!ignore && !plan.some(r => r.path === ".waffle/.gitignore"))
            plan.unshift({path:".waffle/.gitignore",expected:null,text:await o.ignoredStores?.() || ""});
          check(signal);
          const writes = await worker.run("copy",{files,plan,original:manifestPath,manifest});
          return {copy:{projectId:original.project.id,plan:writes},copiedHashes};
        } finally { await worker.run("aborted",{token:stagedPlan.token}); }
      });
      checkCopy(copiedHashes);
      return copy;
    }
    const originalKey = (id,asset) => JSON.stringify([id,asset.sha256]);
    function draftCursor() {
      // (What followed goes with a draft opened, started or released here: a released design does not follow again.)
      const here = sharedEdit && unsavedHere();
      const edited = withPrior(here ? writtenRows() : dirty.size ? unsavedRows() : [],{others:false}), sent = new Set(edited.map(row => row.id));
      // The definitions these use go with them, unedited too: another window's save can drop one from the folder. (One it
      // has dropped already has no saved record to keep: the definition itself is sent.)
      const used = definitionsOf({documents:edited.map(row => document(row.id) || {}),variants:sharedEdit?.value.variants,library:project.library});
      const rows = [...edited,...project.library.filter(d => used.has(d.id) && !sent.has(d.id)).map(d =>
        ({id:d.id,name:d.name,kind:"library",used:true,...(!hashOf(d.id) && {owner:d,put:[],remove:[]})}))].map(row => ({...row,baseHash:hashOf(row.id)}));
      const chunks = sharedEdit && unsavedChunks();
      const settings = sharedEdit && {seq:sharedEdit.seq,value:chunks ? {...sharedEdit.value,revisionStore:chunks} : sharedEdit.value,baseHash:manifestHash,
        // The packs with the other chunks: a later save can drop them from the folder's list, and their files stay.
        packs:revisionPacks,
        // A draft opened, started or released here fits only the documents as this window read them.
        ...(here && {read:[...saved.keys()].filter(member).map(id => [id,hashOf(id)])})};
      const attachments = [...staged.values()], base = manifestHash;
      const state = draftState(project);
      // Files the project itself or a frozen revision names, whether or not a document still shows them.
      const projectAttachments = [...attachments.filter(a => a.ownerId === project.id),...revisionAttachments()];
      return {...state,rows,lists:movedLists(rows),settings,attachments,projectAttachments,held:{...project.revisionAssets},covered:(id,seq) => savedSequences.get(id) >= seq || dirty.discarded(id,seq),
        current:() => !closed && sameState(state,draftState(project)) && base === manifestHash && rows.every(r => hashOf(r.id) === r.baseHash)};
    }
    // What a private draft keeps of these edited owners and of the project's settings. The settings are kept as they are,
    // with the frozen revisions' chunks no saved pack holds (draftCursor), so no manifest is planned for them. With both
    // go the files the folder does not have: staged attachments, and bytes held in memory only, each under its path as a
    // save would write it (format-2-model.js heldBytes). originals: the keys of those the settings need. own: the
    // revisions with work of this window (revision-store.js ownWork).
    async function draftSnapshot(changes,capture,existing) {
      await writeQueue;
      const snapshot = changes.length ? await throughRestart(async () => {
        if (o.afterMove) await o.afterMove();
        return worker.run("draftOwners",{changes:changes.map(whole).map(row=>row.put ? captureChange(row) : row),attachments:capture.attachments,omit:omittedFor(changes),
          bases:changes.map(row => row.baseHash).filter(hash => existing.includes("base/" + hash + "/0"))});
      }) :
        {rows:[],held:[],bases:[]};
      const assets = snapshot.bases.flatMap(({sha256,bytes}) => Array.from({length:Math.ceil(bytes.length / BASE_PART)},(_,i) =>
        ({key:"base/" + sha256 + "/" + i,bytes:bytes.subarray(i * BASE_PART,(i + 1) * BASE_PART)}))), previous = new Set(existing);
      const partsOf = hash => [...existing,...assets.map(a => a.key)].filter(key => key.startsWith("base/" + hash));
      const pending = new Map(capture.attachments.map(a => [originalKey(a.ownerId,a.assetRef),a]));
      const held = new Map([...Object.entries(capture.held),...snapshot.held.map(row => [row.path,row])]);
      async function keep(ownerId,path,live) {
        const key = live ? originalKey(ownerId,live.assetRef) : path;
        if (previous.has(key)) return key;
        previous.add(key);
        if (!live) {
          const {mediaType,data} = held.get(path);
          assets.push({key,path,ownerId,assetRef:{sha256:path.match(/[0-9a-f]{64}/)[0],byteLength:globalThis.WaffleBase64.decode(data).length,mediaType},data});
          return key;
        }
        if (!host.folderDraftAssetProof || !host.folderRestoreDraftAsset || !host.folderReadAsset)
          throw Error("This host cannot keep the newly attached original in a private draft.");
        const {bytes} = await readAsset({...live,purpose:"private draft"});
        const {proof} = await host.folderDraftAssetProof({grant,...live});
        if (typeof proof !== "string" || !sha.test(proof)) throw Error("The private original could not be authenticated.");
        assets.push({key,ownerId,assetRef:live.assetRef,bytes,proof});
        return key;
      }
      for (const row of snapshot.rows) {
        row.originals = row.edits ? partsOf(row.baseHash) : [];
        for (const raw of row.assetRefs || []) {
          const assetRef = {sha256:raw.sha256,byteLength:raw.byteLength,mediaType:raw.mediaType};
          const live = pending.get(originalKey(row.id,assetRef));
          if (live || held.has(raw.path)) { row.originals.push(await keep(row.id,raw.path,live)); continue; }
          // A new typed reference with no pending token must point to an existing verified
          // content-addressed member, as required by Save. Missing originals cannot be
          // represented by a successful private draft.
          if (snapshot.verify.includes(assetRef.sha256)) await withLease({purpose:"draft original"},async reader => {
            const [record] = await reader.read(["assets/"+assetRef.sha256],{optional:true});
            if (!record) throw Error("The newly referenced original is unavailable. Add the attachment again.");
            await worker.run("draftBinary",{record,asset:assetRef});
          });
        }
        delete row.assetRefs;
      }
      const originals = [];
      let own;
      if (capture.settings) {
        const {revisions} = capture.settings.value, R = revisions?.length && await revisionModel();
        if (R) own = R.ownWork({revisions,revisionStore:project.revisionStore},savedRevisions,await savedOpen(R,revisions));
        for (const live of capture.projectAttachments) originals.push(await keep(live.ownerId,null,live));
        for (const path of Object.keys(capture.held)) originals.push(await keep(project.id,path));
      }
      return {rows:snapshot.rows,assets,originals,own};
    }
    async function checkDraft(reader,head,unresolved) {
      const [root] = await reader.read([manifestPath]);
      const settings = head.settings && WaffleRevisionRecord.withoutSnapshotData(head.settings.value);
      const disk = await worker.run("manifest",{record:root,install:false,settings});
      if (disk.project.id !== project.id) throw Error("The saved project identity changed. Reopen its folder.");
      // Older records without a draft state are still recoverable as separate copies, even for equal bytes.
      if (head.settings && !sameState(head,draftState(head.settings.value))) return "changed";
      const refs = new Map(disk.members.map(r => [r.id,r])), state = draftState(disk.project);
      const digestOf = async member => member && (await reader.read([member.path],{optional:true}))[0]?.sha256 || null;
      if (!sameState(head,state)) {
        if (!head.settings?.read) return "changed";
        for (const [id,hash] of head.settings.read) if (await digestOf(refs.get(id)) !== hash) return "changed";
      }
      let matches = true, unchanged = true;
      for (const row of head.rows) {
        const member = refs.get(row.id);
        if (row.used && member) continue;
        const digest = await digestOf(member);
        const alreadySaved = digest === row.desiredHash && (row.deleted ? !member : member?.path === row.path);
        if (!alreadySaved) {
          unresolved?.add(row.id);
          unchanged = false;
          if (dirty.has(row.id) || conflicts.has(row.id) || digest !== row.baseHash) matches = false;
        }
      }
      // (A draft of an earlier Waffle has the layout blocks in its settings, and can be the only copy of one.)
      const held = new Map((project.layoutBlocks || []).map(block => [block.id,block]));
      if (settings && !(disk.sameSettings && (settings.layoutBlocks || []).every(block => same(block,held.get(block.id))))) {
        unresolved?.add(project.id);
        unchanged = false;
        if (head.settings.baseHash !== root.sha256 || sharedEdit) matches = false;
      }
      if (!sameState(state,draftState(project)) || WaffleRevisionRecord.locked(project)) return "changed";
      if (head.lists?.some(ids => arrange(disk.members.slice(),ids))) unchanged = false;
      return unchanged ? "saved" : matches ? "matches" : "changed";
    }
    const classifyDraft = head => withLease({purpose:"draft review"},reader => checkDraft(reader,head));
    async function separateDraft(bundle) {
      // A recovery copy needs its drafted owners and their actual sheet/library dependencies.
      // Resolve that graph by ID under one lease. An unrelated sheet may be missing or very large.
      return withLease({purpose:"draft copy"},async reader => {
        const [root] = await reader.read([manifestPath]);
        const index = await worker.run("manifest",{record:root,install:false});
        if (index.project.id !== project.id || index.readOnly || index.newer || bundle.rows.some(r => r.newer || r.nativeCopy))
          throw Error("A newer Waffle version is needed to open a separate recovery copy without losing records. The private draft is still available.");
        // The copy holds its files as an unsaved project does (revisionAssets), so its autosave keeps them until it is saved.
        const copyProject = index.project, held = copyProject.revisionAssets = {}, drafted = bundle.header?.settings;
        const packs = [...new Map([...(index.revisionPacks || []),...(drafted?.packs || [])].map(ref => [ref.sha256,ref])).values()];
        // A copy has no folder to read its frozen revisions from later: it takes their chunks now, and keeps the saved
        // revisions whose chunks it has (folder-project-ui.js recoverRevisions leaves the others out, with a note).
        // The images and 3D models the revisions name come too.
        const optional = path => reader.read([path]).then(files => files[0],error => { if (closed) throw error; return null; });
        const revisions = [...(copyProject.revisions || []),...(drafted?.value.revisions || [])], records = [];
        for await (const [,file] of readFiles(reader,packs.map(packFile))) records.push(file);
        const {store,assetPaths} = await worker.run("revisionPacks",{refs:packs,records,revisions});
        if (packs.length) copyProject.revisionStore = store;
        const R = copyProject.revisions?.length && await revisionModel();
        const savedRevisions = R ? copyProject.revisions.filter(R.backedRevisions(copyProject.revisionStore)) : [];
        const take = async (path,asset,record) => { held[path] = {mediaType:asset.mediaType,data:await worker.run("draftBinary",{record,asset})}; };
        for (const {path,assetRef,data,bytes} of bundle.originals)
          held[path || "assets/"+assetRef.sha256] = {mediaType:assetRef.mediaType,data:data || globalThis.WaffleFolderDrafts.base64(bytes)};
        const named = new Map(revisions.flatMap(r => r.assets || []).map(ref => [ref.sha256,ref]));
        for (const path of assetPaths) if (!held[path]) {
          const record = await optional(path), asset = {...named.get(path.match(/[0-9a-f]{64}/)[0]),kind:path.startsWith("models/") ? "model" : "asset"};
          if (record) await take(path,asset,record).catch(error => { if (closed) throw error; }); // (Damaged: as good as missing.)
        }
        const refs = new Map(index.members.map(r => [r.id,r])), seen = new Set(bundle.rows.map(r => r.id));
        const extra = [], links = new Map(), left = [], pending = bundle.rows.filter(r => !r.deleted);
        if (!pending.some(r => docs.has(r.kind))) {
          const entry = index.members.find(r => docs.has(r.kind) && !seen.has(r.id));
          if (entry) extra.push(entry.id);
        }
        async function assetOf(row,ref) {
          if (held[ref.path]) return;
          let record;
          if (ref.kind === "asset" && host.folderReadAsset) {
            const value = await readAssetWith(reader,row.id,{sha256:ref.sha256,mediaType:ref.mediaType,byteLength:ref.byteLength},undefined,"draft copy",undefined,false);
            record = {bytes:value.bytes};
          } else [record] = await reader.read([ref.path]);
          await take(ref.path,ref,record);
        }
        async function include(row) {
          for (const id of [...(row.deps?.definitions || []),...(row.deps?.documents || [])]) if (!seen.has(id)) {
            const link = row.owner.items?.find(item => item.sheet === id || item.def === id);
            extra.push(id); links.set(id,link?.name || link?.ref || row.name);
          }
          for (const ref of row.binaries || []) await assetOf(row,ref);
        }
        // The alternates of the variants, and the originals of the mirrored copies among what the copy has by now.
        const {variants = []} = drafted?.value || copyProject;
        function unmet() {
          const owners = [...pending.map(row => row.owner),...copyProject.documents,...copyProject.library];
          for (const id of definitionsOf({documents:owners,variants,library:owners})) if (id && !seen.has(id)) {
            const link = owners.find(d => d.mirrorOf === id) || variants.find(v => Object.values(v.parts || {}).some(p => p?.alternate?.def === id));
            extra.push(id); links.set(id,link?.name || id);
          }
          return extra.length;
        }
        for (const row of pending) await include(row);
        for (let i=0; i<extra.length || i<unmet(); i++) {
          const id = extra[i]; if (seen.has(id)) continue;
          seen.add(id);
          const ref = refs.get(id), [record] = ref ? await reader.read([ref.path],{optional:links.has(id)}) : [];
          // A sheet another window deleted leaves the copy as it leaves an open window, and a damaged file is as good as
          // missing. The recovery says so.
          const row = record && await worker.run("draftDependency",{record,ref}).catch(error => { if (closed || !links.has(id)) throw error; });
          if (!row) { left.push(links.get(id)); continue; }
          if (row.readOnly || row.newer) throw Error("A newer Waffle version is needed for a referenced recovery document.");
          listOf(copyProject,row.kind).push(row.owner);
          await include(row);
        }
        return {project:copyProject,savedRevisions,left};
      });
    }
    async function verifyDraftOriginal(a) {
      if (!a.proof) {
        await worker.run("draftBinary",{record:{data:a.data},asset:a.assetRef});
        return null;
      }
      if (!host.folderRestoreDraftAsset) throw Error("This host cannot restore the private attachment.");
      const data = globalThis.WaffleFolderDrafts.base64(a.bytes);
      const receipt = await host.folderRestoreDraftAsset({grant,ownerId:a.ownerId,assetRef:a.assetRef,proof:a.proof,data});
      if (!receipt?.assetToken || !sameAsset(a.assetRef,receipt.assetRef) || receipt.ownerId && receipt.ownerId !== a.ownerId)
        throw Error("The attachment recovery receipt did not match its document.");
      return {...receipt,ownerId:a.ownerId};
    }
    async function restoreDraft(bundle,separate) {
      if (closed || !o.restoreDraft) throw Error("Open this folder in an editable Waffle window to recover the draft.");
      const originals = new Map(bundle.originals.map(a => [a.key,a]));
      for (const [i,row] of bundle.rows.entries()) if (row.edits) {
        const isBase = key => key.startsWith("base/"), base = row.originals.filter(isBase).map(key => originals.get(key)?.bytes);
        bundle.rows[i] = {...row,...await worker.run("draftOwner",{row,base}),originals:row.originals.filter(key => !isBase(key))};
      }
      bundle.originals = bundle.originals.filter(a => !a.key.startsWith("base/"));
      if (separate) {
        for (const original of bundle.originals) {
          const verified = await verifyDraftOriginal(original);
          if (verified) await host.folderDropAsset({grant,assetToken:verified.assetToken});
        }
        const copy = await separateDraft(bundle);
        if (closed) throw Error("The original folder was closed.");
        return o.restoreDraft({bundle,separate,session:api,copy});
      }
      for (const {id} of bundle.header.settings?.value.layoutBlocks || []) if (member(id) && !saved.has(id)) await ensureDocument(id,{purpose:"draft recovery"});
      // A list the draft has in an order of its own is read whole first: what is read later goes where the folder has it.
      const arranged = new Set((bundle.header.lists || []).flat().filter(member).map(id => listOf(project,member(id).kind)));
      const only = closureRoots("draft recovery").filter(ref => arranged.has(listOf(project,ref.kind))).map(ref => ref.id);
      if (only.length) await requireClosure({purpose:"draft recovery",only}).catch(error => {
        if (closed || error.name === "AbortError") throw error;
        notify("diagnostic",{message:error.message});
      });
      // (The draft's own copy of a definition it uses goes back when the folder's file is missing or damaged.)
      const missing = new Set();
      for (const row of bundle.rows) {
        const ref = member(row.id);
        if (ref && !saved.has(row.id)) {
          if (authored.has(ref.kind)) await ensureDocument(row.id,{purpose:"draft recovery"});
          else if (ref.kind === "library") await withLease({purpose:"draft recovery",hydrate:true},r => loadDefinitions(r,[row.id],"draft recovery")).catch(error => {
            if (closed || error.name === "AbortError") throw error;
            missing.add(row.id);
            if (error.code !== "missing-definition") notify("diagnostic",{id:row.id,path:error.path,message:located(error,ref.path)});
          });
        }
      }
      const issued = [], copies = [];
      try {
        for (const a of bundle.originals) {
          const receipt = await verifyDraftOriginal(a);
          if (receipt) issued.push(receipt);
        }
        // No writes can interleave with this read lease. Recheck disk and the live editor immediately before the one Undo edit.
        await withLease({purpose:"draft recovery"},async reader => {
          const unresolved = new Set();
          if (await checkDraft(reader,bundle.header,unresolved) !== "matches" || closed) throw Error("The folder changed during review. Open this draft separately.");
          const state = draftState(project);
          bundle.rows = bundle.rows.filter(r => unresolved.has(r.id) || missing.has(r.id));
          for (const row of bundle.rows) if (row.nativeCopy && row.owner && !member(row.id)) {
            if (globalThis.WaffleHost && host === globalThis.WaffleHost)
              throw Error("Re-add the original read-only file to verify a fresh copy. The private draft is still available.");
            copies.push((await prepareNativeCopy(row.owner,row.kind,row.nativeCopy,null,reader))());
          }
          if (!unresolved.has(project.id)) bundle.header = {...bundle.header,settings:null};
          // Only the files that what is put back names.
          const needed = new Set([...bundle.rows,bundle.header.settings].flatMap(row => row?.originals || []));
          bundle.originals = bundle.originals.filter(a => needed.has(a.key));
          for (const a of issued) {
            if (needed.has(originalKey(a.ownerId,a.assetRef))) stageAttachment(a);
            else await host.folderDropAsset?.({grant,assetToken:a.assetToken});
          }
          if (!sameState(state,draftState(project)) || !await o.restoreDraft({bundle,separate:false,session:api})) throw Error("The document changed during recovery.");
        });
        const recovered = bundle.rows.map(r => [r.id,dirty.get(r.id)?.seq]);
        if (bundle.header.settings) recovered.push([project.id,sharedEdit?.seq]);
        return Object.assign(() => recovered.length > 0 && recovered.every(([id,seq]) => seq && (savedSequences.get(id) || 0) >= seq),
          // (Not once it was undone, or a document of it discarded or read again from the folder.)
          {applied:() => bundle.applied?.() !== false && !recovered.some(([id,seq]) => dirty.discarded(id,seq))});
      } catch (error) {
        for (const discard of copies) discard();
        for (const a of issued) {
          const k = a.ownerId + "/" + a.assetRef.sha256;
          if (staged.get(k)?.assetToken === a.assetToken) staged.delete(k);
          await host.folderDropAsset?.({grant,assetToken:a.assetToken}).catch(() => {});
        }
        throw error;
      }
    }
    async function downloadSaved(deliver) {
      const saved = lastSave;
      const current = () => !closed && saved === lastSave;
      try {
        if (!await deliver(current)) return false;
      } catch (error) {
        if (!current()) return false;
        throw error;
      }
      if (pendingDownload && current()) {
        pendingDownload = false;
        notify("dirty");
      }
      return true;
    }
    // A member a save has written for the first time counts as read: another window's change to it is followed or reviewed.
    // (That holds from the write on: the record of it can be lost with a worker.)
    function ownWritten(id) {
      const owner = listsOf(project).flat().find(d => d.id === id);
      if (owner) owners.set(id,owner);
    }
    // (One whose record is not read by now is read after the next save.)
    const readWritten = () => Promise.all([...acknowledgedHashes.keys()].filter(id => member(id) && !saved.has(id)).map(async id => {
      const result = await worker.run("savedOwner",{id});
      if (!result) return;
      if (!owners.has(id)) owners.set(id,result.owner);
      saved.set(id,cursorOf(result));
    }));
    // The definitions a save of these rows reads before it writes. A deleted one that is still used stays in the folder and
    // comes back to the library: returns the IDs of these. One placed here that another window saved meanwhile is read, as
    // the save writes over its file.
    async function definitionsFirst(reader, rows, removed, written) {
      const placed = rows.filter(row => row.kind === "library" && unreadListed(row.id));
      const named = removed.length ? await usedInFolder(reader,removed.map(row => row.id),written) : new Set();
      const rowSet = new Set(rows), used = new Set(removed.filter(row => named.has(row.id) || !rowSet.has(row)).map(row => row.id));
      if (!used.size && !placed.length) return used;
      try { await loadDefinitions(reader,[...used,...placed.map(row => row.id)],"definition",readAbort.signal); }
      // (One placed here whose file is gone from the folder is written as new.)
      catch (error) { if (error.code !== "missing-definition" || error.ids.some(id => used.has(id))) throw error; }
      if (used.size) notify("loaded",{kind:"project",purpose:"disk"});
      return used;
    }
    // The project as this window read it: if another window saved the manifest since (its revisions, its open draft, a
    // release), or a document while a change of the open revision made here is unsaved (a release, a draft opened or
    // started, of the design this window read), this window reads the folder first (and follows it, as prepareFollow
    // says), and the save is made again from there. So does one of a document with no saved copy in the worker. Returns
    // what to say then. (The written files' own bases are checked by the host as always.)
    const readsNow = " This window reads it now: save again.", NOT_SAVED = "The project was not saved. ";
    async function movedOn(reader, written) {
      const away = [...written].filter(id => baseless.has(id) || unreadListedDoc(id));
      const skipped = away.map(id => unreadable.get(id)).filter(Boolean);
      if (skipped.length) return NOT_SAVED + unread(skipped);
      if (away.length) return someOf(away.map(id => member(id)?.name ?? id)) + (away.some(id => baseless.has(id)) ?
        " changed on disk, or could not be read, while the project worker restarted." : " changed on disk since this window read it.") + readsNow;
      const same = (await reader.read([manifestPath]))[0]?.sha256 === manifestHash && !(unsavedHere() && await documentsMoved(reader, new Set(), true));
      return same ? "" : "The project changed on disk since this window read it." + readsNow;
    }
    // A written row is saved. An edit made to its owner during the write is not.
    function rowSaved(row) {
      savedSequences.set(row.id,row.seq);
      const newer = dirty.get(row.id);
      if (!newer || newer.seq === row.seq) { dirty.done(row.id); return; }
      const put = new Map(newer.put), remove = new Set(newer.remove), tableCells=new Map(newer.tableCells);
      for (const [id, item] of row.put) if (put.get(id) === item) {put.delete(id);tableCells.delete(id);}
      for (const id of row.remove) remove.delete(id);
      const settings = newer.settings === row.settings ? undefined : newer.settings;
      const owner = newer.owner === row.owner ? undefined : newer.owner;
      const name = newer.name === row.name ? undefined : newer.name;
      if (!put.size && !remove.size && !settings && !owner && !name && newer.deleted === row.deleted) dirty.done(row.id);
      else dirty.set(row.id, {...newer, put, remove, tableCells, settings, owner, name});
    }
    function save({documentId = activeDoc, all = false, only, editorMs = 0, started = stamp()} = {}) {
      if (synchronizing) return latestRead.then(() => save({documentId, all, only, editorMs, started}));
      // A pending editor can now have committed its work to the old draft. Follow
      // before selecting what to save, even when the editor discarded its changes.
      if (switchedAway?.pending) return synchronize([],true).then(() => {
        if (closed) throw stopped();
        if (switchedAway?.pending) throw Error(switchedAway.pending);
        return save({documentId, all, only, editorMs, started});
      });
      outsideCause();
      const selecting = stamp();
      const diagnostics = globalThis.WaffleDiagnostics?.performance;
      if (switchedAway) {
        diagnostics?.begin("save","save")?.end("failed");
        return Promise.reject(Error("Rev " + switchedAway.letter + " was opened in another window. Save a copy to keep this window's edits."));
      }
      if (readOnly) {
        diagnostics?.begin("save","save")?.end("failed");
        return Promise.reject(Error(formatDiagnostic || "This project is read-only. Save a copy to edit it."));
      }
      const activeOnly = !all && (!only || only.length === 1 && only[0] === documentId) && documentId === activeDoc;
      const activeUpgrade = activeOnly && saved.get(documentId)?.upgradePending ? documentId : undefined;
      const ready = writtenRows(), selects = row => all || (only ? only.includes(row.id) : row.id === documentId);
      const projectEdit = all ? sharedEdit : null, own = ready.filter(selects);
      const use = withPrior(own,{settings:projectEdit}), removed = [...dirty.values()].filter(row => selects(row) && removesDefinition(row) && isListed(row.id));
      const selected = new Set(use.map(row => row.id));
      if (activeUpgrade) selected.add(activeUpgrade);
      if (conflicts.size) {
        const settings = conflicts.get(project.id);
        const blocked = settings ? [settings] : [...selected].map(id => conflicts.get(id)).filter(Boolean);
        if (blocked.length) {
          diagnostics?.begin("save","save")?.end("failed");
          notify("outside",{notice:"",edited:[],conflicts:blocked});
          return Promise.reject(Error(settings ? "Resolve the project settings conflict before saving." : "Resolve the changed file before saving."));
        }
      }
      const away = new Set(ready.filter(row => row.kind === "library" && !row.deleted && !isListed(row.id) && !selected.has(row.id)).map(row => row.id));
      // (A document of a draft the folder does not have open yet would be saved into the one it has.)
      const mustSaveAll = unsavedHere() || use.some(row => row.group && (sharedEdit?.group === row.group ||
        [...dirty.values()].some(other => other.group === row.group && !selected.has(other.id)))) ||
        away.size > 0 && [...definitionsOf({documents:project.documents.filter(d => selected.has(d.id)),library:project.library})].some(id => away.has(id));
      if (!all && mustSaveAll) {
        diagnostics?.begin("save","save")?.end("cancelled");
        return Promise.resolve({saved: false, needsSaveAll: true});
      }
      const sidecarEdit = all ? sidecarsDirty : 0;
      const attachments = [...staged.values()].filter(a => selected.has(a.ownerId) || projectEdit && a.ownerId === project.id), lists = movedLists(use);
      if (!use.length && !removed.length && !projectEdit && !sidecarEdit && !activeUpgrade) return Promise.resolve({saved:true,clean:true});
      let timing = diagnostics?.queue("save","save");
      const copper = captureSavedCopper(own);
      cancelBackground();
      pendingSave++; notify("saving");
      editorMs += stamp() - selecting;
      let deliver, reject, acknowledgedToEditor = false;
      const receipt = new Promise((resolve,fail) => { deliver = resolve; reject = fail; });
      function settle(error,reply) {
        pendingSave--; notify("saving");
        if (error) reject(error); else { acknowledgedToEditor = true; deliver(reply); }
      }
      const write = writeQueue.then(async () => {
        await Promise.all(readers);
        check(readAbort.signal);
        // Edits a discard queued before this write took back are not written, nor are their owners saved.
        let rows = use.filter(row => !dirty.discarded(row.id,row.seq));
        const written = new Set(rows.map(row => row.id));
        if (activeUpgrade) written.add(activeUpgrade);
        const stale = await withLease({purpose:"save",duringWrite:true,hydrate:true}, async reader => {
          const moved = await movedOn(reader,written);
          if (moved) return moved;
          const stay = await definitionsFirst(reader,rows,removed,written);
          rows = rows.filter(row => !stay.has(row.id));
          for (const id of stay) written.delete(id);
          return "";
        });
        if (stale) {
          saveAgain = true;
          queueMicrotask(() => { synchronizeUnattended([],true); });
          throw Object.assign(Error(stale), {code:"followed"});
        }
        timing?.start();
        const collab = WaffleKernelHost.collab();
        // The worker can prepare a plan while the host refreshes ownership. The plan is
        // still private, and a refusal must discard its token before the next queued write.
        const ownershipCheck = typeof collab?.beforeSave === "function" && collab.lockingActive?.() ? collab.beforeSave(api,written) : null;
        const ownership = ownershipCheck && typeof ownershipCheck.then === "function" ? ownershipCheck.catch(error => ({error})) : null;
        const sidecars = sidecarEdit ? await takeSidecars(readAbort.signal) : null;
        const planned = await projectPlan(projectEdit?.value,{duringWrite:true}), {revisions,revisionAssets} = planned;
        let slice = stamp();
        const capture = compact => rows.map(row => captureWith(copper,row,compact));
        const changes = capture(true), message={changes,attachments,lists,upgradeOwnerId:activeUpgrade,
          importIndexes:sidecars?.refs,...planned};
        const preparing = worker.run("plan",message);
        editorMs += stamp() - slice;
        let pending;
        try { pending=await preparing; }
        catch(error){
          if(!changes.some(change=>change.tableCells?.length) || !staleTableEdit(error))throw error;
          slice=stamp();
          const fallback=worker.run("plan",{...message,changes:capture(false)});
          editorMs+=stamp()-slice;
          pending=await fallback;
        }
        let plan = [...(sidecars?.plan || []),...pending.plan], landed;
        try {
          if (ownership) {
            const denied = await ownership;
            if (denied) throw denied.error;
          }
          check(readAbort.signal);
          const planReady = stamp();
          if (pending.existingAssets.length || pending.payloads.length) await withLease({signal:readAbort.signal,purpose:"attachment verification",duringWrite:true},async reader => {
            const reusable = new Set();
            for (const payload of pending.payloads) {
              const [record] = await reader.read([payload.path],{optional:true});
              if (!record) continue;
              if (record.sha256 !== payload.sha256) throw Error(payload.path + " has changed on disk.");
              reusable.add(payload.path);
            }
            if (reusable.size) plan = plan.filter(row => !reusable.has(row.path));
            for (const asset of pending.existingAssets) {
              const [record] = await reader.read(["assets/"+asset.sha256]);
              await worker.run("asset",{record,asset});
            }
          });
          landed = await beforeCommit();
          slice = stamp();
          if (plan.length) notify("write-start");
          const posted = stamp();
          // Ready separates preparation from the host commit round trip.
          timing?.ready();
          const writing = plan.length ? host.folderCommit({grant,projectId:project.id,manifest:manifestPath,plan}) : {saved:true,hashes:{}};
          editorMs += stamp() - slice;
          const reply = await writing, acknowledged = stamp();
          if (!reply.saved) throw Error(reply.error || "The folder could not be saved.");
          timing?.end(plan.length && reply.saved === true && !folder.temporary &&
            (!folder.standalone || folder.standalone.nativeGrant) ? "durable" : "completed");
          timing = null;
          for (const {doc,stamp} of rows.map(row => copper.get(row.id)).filter(Boolean)) savedCopper.set(doc,stamp);
          for (const {id,copperBases} of rows) if (copperBases) rewritten[rewrites(owners.get(id),copperBases) ? "add" : "delete"](owners.get(id));
          if (reply.hashes?.[manifestPath]) {
            manifestHash = reply.hashes[manifestPath];
            const written = pending.plan.find(row => row.path === manifestPath);
            manifestFile = written.splice ? [...manifestFile,written] : [written];
          }
          if (revisionAssets) for (const path of Object.keys(revisionAssets)) delete project.revisionAssets?.[path];
          if (project.revisionAssets && !Object.keys(project.revisionAssets).length) delete project.revisionAssets;
          if (revisions) {
            const kept = new Set(revisions.keep.map(ref => ref.sha256)), added = pending.revisionPacks || [];
            packIndex = [...packIndex.filter(pack => kept.has(pack.ref.sha256)),...added];
            const keep = new Map(revisions.keep.map(ref => [ref.sha256, ref]));
            // A revision the plan left alone (unavailable) keeps the packs it had.
            revisionPacksOf = {...revisionPacksOf,...Object.fromEntries(Object.entries(revisions.entries).map(([id, use]) =>
              [id, [...use.keep.map(sha => keep.get(sha)),...(use.fresh ? added.map(pack => pack.ref) : [])]]))};
            const ids = new Set([...Object.keys(revisions.entries),...(project.revisions || []).map(r => r.id)]);
            revisionPacksOf = Object.fromEntries(Object.entries(revisionPacksOf).filter(([id]) => ids.has(id)));
            revisionPacks = [...new Map(Object.values(revisionPacksOf).flat().map(ref => [ref.sha256, ref])).values()];
          }
          const upgradedOwner = saved.get(pending.upgraded);
          if (upgradedOwner && reply.hashes?.[upgradedOwner.path]) upgradedOwner.upgradePending = false;
          for (const row of pending.membership) {
            if (!positions.has(row.id)) positions.set(row.id,nextPosition++);
            membership.set(row.id, {...row, kind: row.docKind || row.kind});
          }
          if (lists.length) membership = indexMembership([...membership.values()].sort((a,b) => a.order === b.order ? 0 : a.order < b.order ? -1 : 1));
          // (A definition deleted here that another window took out of the folder first: the plan had nothing to remove.)
          const unlisted = rows.filter(row => row.deleted && member(row.id)?.unlisted).map(row => row.id);
          for (const id of [...pending.dropped,...unlisted]) { membership.delete(id); positions.delete(id); owners.delete(id); saved.delete(id); }
          rows.forEach(rowSaved);
          if (projectEdit) { savedSequences.set(project.id,projectEdit.seq); savedRevisions = clone(projectEdit.value.revisions || []); savedWorking = clone(projectEdit.value.revision ?? null); }
          if (projectEdit && sharedEdit?.seq === projectEdit.seq) sharedEdit = null;
          if (sidecars) {
            for (const ref of importIndexes()) membership.delete(ref.id);
            for (const ref of sidecars.refs) membership.set(ref.id,{...ref,kind:"import-index"});
            indexedMembership = null;
            if (sidecarsDirty === sidecarEdit) sidecarsDirty = 0;
          }
          for (const added of [...attachments,...planned.revisionAttachments])
            if (pending.plan.some(p => p.assetToken === added.assetToken)) staged.delete(added.ownerId + "/" + added.assetRef.sha256);
          for (const id of written) {
            const next = membership.get(id), record = saved.get(id);
            if (record?.followed) record.followed = undefined;
            if (!next) acknowledgedHashes.delete(id);
            else if (reply.hashes?.[next.path]) {
              acknowledgedHashes.set(id,reply.hashes[next.path]);
              if (record) saved.set(id, {...record,path:next.path,sha256:reply.hashes[next.path]});
              else ownWritten(id);
            }
          }
          lastSave = {started,planReady,posted,acknowledged,...pending.metrics,transaction:reply.transaction,paths:plan.map(p => p.path),
            ownerIds: [...written], splices: pending.plan.reduce((n, p) => n + (p.splice?.edits.length || 0), 0)};
          const timings = lastSave;
          const accepting = worker.run("accepted", {token: pending.token, hashes: reply.hashes || {}});
          landed();
          if (folder.temporary) pendingDownload = true;
          notify("saved", lastSave);
          notify("write-stop");
          lastSave.editorMs = editorMs + stamp() - acknowledged;
          settle(null,reply);
          await accepting;
          await readWritten().catch(error => notify("diagnostic",{message:located(error)}));
          timings.cursorSettled = stamp();
        } catch (error) {
          landed?.();
          notify("write-stop");
          await worker.run("aborted", {token: pending.token}).catch(() => {});
          throw error;
        }
      }).catch(error => {
        timing?.end(error?.name === "AbortError" ? "cancelled" : "failed");
        // (Without its worker nothing was written, and the error is about the worker.)
        if (!acknowledgedToEditor) settle(/^worker-/.test(error?.code) ? Object.assign(Error(NOT_SAVED + error.message,{cause:error}),{code:error.code}) : error);
        else {
          readOnly = true;
          notify("diagnostic",{message:"The save is durable. Reopen the folder to continue editing."});
        }
      }).finally(schedule);
      writeQueue = write;
      return receipt;
    }
    // The frozen revisions' chunks, read on demand: every pack the manifest lists, each checked against its digest, joined
    // to the chunks already in memory (a revision frozen before the read). The chunks are outside the undo journal
    // (journal.js UNTRACKED), so reading them is no edit. A pack that is missing or damaged leaves the revisions that
    // read it unavailable (project.revisionsUnavailable), with the reason; the project and the other revisions work.
    const revisionModel = () => globalThis.WaffleRevisionStore || globalThis.WaffleLazy.need("WaffleRevisionStore");
    async function revisionStore() {
      const {store} = await readRevisions();
      return store;
    }
    // Reads files in groups, given as [path, size], and yields [path, file] in their order, or [path, null, error] for
    // one the host refuses. It refuses the whole group for that one, or for the size of the group: each half is read
    // again then. (A file of unknown size is read by itself.)
    const GROUP_FILES = 64, GROUP_BYTES = 16 * 1024 * 1024, packFile = ref => ["assets/" + ref.sha256,ref.byteLength];
    async function* readFiles(reader, files) {
      async function read(paths) {
        try { return (await reader.read(paths)).map((file,i) => [paths[i],file]); }
        catch (error) {
          if (closed || error?.name === "AbortError") throw error;
          const half = paths.length >> 1;
          if (half) return [...await read(paths.slice(0,half)),...await read(paths.slice(half))];
          // (Without the manifest it is the lease or the folder that is gone, which says nothing of this file.)
          await reader.read([manifestPath]).catch(() => { throw error; });
          return [[paths[0],null,error]];
        }
      }
      let group = [], bytes = 0;
      for (const [path,size = GROUP_BYTES] of files) {
        if (group.length && (group.length === GROUP_FILES || bytes + size > GROUP_BYTES)) { yield* await read(group); group = []; bytes = 0; }
        group.push(path); bytes += size;
      }
      if (group.length) yield* await read(group);
    }
    async function readPacks(reader, refs, revisions) {
      // A pack that is missing, or whose bytes are not its name, leaves only the revisions that read it unavailable.
      const records = [], refused = [];
      for await (const [,file,error] of readFiles(reader,refs.map(packFile))) {
        if (error) refused.push({ref:refs[records.length],reason:error.state === "conflict" || /changed|differ|verification/i.test(String(error.message)) ? "damaged" : "missing"});
        records.push(file);
      }
      const out = await worker.run("revisionPacks",{refs,records,revisions});
      const named = new Set(refused.map(x => x.ref.sha256));
      // The assets and models only a revision names are read too: one that is gone leaves that revision
      // unavailable (Start from it would bring back a reference the project cannot find). Not one this window has for the
      // next save.
      const missingAssets = new Set(), waiting = new Set([...staged.values()].map(a => "assets/" + a.assetRef.sha256));
      const sizes = new Map((revisions || []).flatMap(r => r.assets || []).map(ref => [ref.sha256,ref.byteLength]));
      const elsewhere = out.assetPaths.filter(path => !project.revisionAssets?.[path] && !waiting.has(path));
      for await (const [path,,error] of readFiles(reader,elsewhere.map(path => [path,sizes.get(path.match(/[0-9a-f]{64}/)?.[0])]))) if (error) missingAssets.add(path);
      return {...out,failed:[...out.failed.filter(x => !named.has(x.ref.sha256)),...refused],missingAssets};
    }
    function checkPacks(R, target, store, read, packsOf) {
      const failed = new Map(read.failed.map(x => [x.ref.sha256,x.reason]));
      R.checkSnapshots(target,store,{packsOf,failed,missingAssets:read.missingAssets,again:target === project && !!packIndex});
    }
    function readRevisions({duringWrite = false, lease, base} = {}) {
      // (A file that was away can be back: the packs are read again while a revision lacks one.)
      if (packIndex && (project.revisionStore || !revisionPacks.length) && !globalThis.WaffleRevisionStore?.unavailable(project).some(x => x.lacks)) return Promise.resolve({store:project.revisionStore,R:globalThis.WaffleRevisionStore});
      // Save waits for open leases. A copy holding one must never queue a
      // second read behind that save or join a viewer already waiting there.
      const independent = duringWrite || !!lease;
      if (revisionLoad && !independent) return revisionLoad;
      const load = (async () => {
        const R = globalThis.WaffleRevisionStore || await globalThis.WaffleLazy.need("WaffleRevisionStore");
        let refs, read;
        do {
          refs = revisionPacks;
          const loadPacks = reader => readPacks(reader,refs,project.revisions);
          if (!refs.length) read = {store:{},packs:[],failed:[],missingAssets:new Set()};
          else read = await (lease ? loadPacks(lease) : withLease({purpose:"revisions",duringWrite},loadPacks));
          if (lease && (refs !== revisionPacks || manifestHash !== base)) throw Error("The revisions changed while preparing the copy. Try File › Save as… again.");
          if (closed) throw stopped();
        } while (refs !== revisionPacks); // the manifest changed during the read: read the new list
        const store = {...read.store,...heldChunks,...project.revisionStore};
        checkPacks(R,project,store,read,revisionPacksOf);
        packIndex = read.packs;
        if (refs.length || project.revisionStore || heldChunks) project.revisionStore = store;
        heldChunks = heldUnsaved = null;
        return {store:project.revisionStore,R};
      })();
      if (independent) return load;
      revisionLoad = load;
      const settle = () => { if (revisionLoad === load) revisionLoad = null; };
      load.then(settle, settle);
      return load;
    }
    // What Save all writes of the frozen revisions in settings (its saved revisions list): revision-store.js packPlan, or null
    // when the saved packs stay as they are (no chunk was read or added in this session, or none is new or dropped).
    // With the chunks in memory the plan names every revision's packs, so a revision whose chunks a kept pack already
    // holds is saved too. Without them no revision's chunks changed: each revision keeps its saved packs, and the
    // folder writer refuses one that has none (format-2-model.js revisionRows).
    async function revisionPlan(settings, options) {
      if (!settings || !(project.revisionStore || heldChunks || project.revisions?.length)) return null;
      const {store,R} = await readRevisions(options);
      if (!store) return null;
      const packs = options.whole ? packIndex.filter(pack => options.whole(pack.ref)) : packIndex;
      return R.packPlan({revisions:settings.revisions,revisionStore:store,revisionsUnavailable:project.revisionsUnavailable},packs);
    }
    // Staged attachments a frozen revision names: a pasted image stays staged until a save writes it, whether or not the
    // design still shows it (revision-store.js: a released revision keeps its assets from the moment of release).
    function revisionAttachments() {
      const named = new Set((project.revisions || []).flatMap(r => (r.assets || []).map(a => a.sha256)));
      return [...staged.values()].filter(a => named.has(a.assetRef.sha256));
    }
    // What a save and a copy plan beside the documents: the settings, the frozen revisions, and the files only those
    // name. The bytes held only in memory (revision-store.js revisionAssets) go with every save, as a draft parked and
    // opened again names them in the design with no change to the revisions.
    // (A copy of them: what a draft parked during the write names waits for the next save.)
    async function projectPlan(settings, options) {
      const revisions = await revisionPlan(settings,options);
      return {manifest:settings,revisions,revisionAssets:project.revisionAssets && {...project.revisionAssets},
        revisionAttachments:settings ? revisionAttachments() : []};
    }
    // The chunks a private draft keeps: those no saved pack holds, including those held since another window's save
    // changed the pack list (heldUnsaved).
    function unsavedChunks() {
      const store = project.revisionStore, saved = new Set(packIndex?.flatMap(pack => pack.hashes)), out = {...heldUnsaved};
      for (const h in store) if (!saved.has(h)) out[h] = store[h];
      return Object.keys(out).length ? out : null;
    }
    function metrics() {
      return {reads:readTrace.slice(),active:activeDoc,loaded:[...owners.keys()],firstPresented,pendingSave:pendingSave>0,lastSave,
        idleCallbacks,hydrationSlices:hydrationSlices.slice()};
    }
    function power() {
      if (globalThis.document?.visibilityState === "hidden") { dirty.settle(); drafts?.flush().catch(() => {}); }
      if (paused()) cancelBackground(); else schedule();
    }
    // A conflict joins the reload's outcome when it is new or changed. One already told (asked about, or kept
    // by Cancel) stays the same detail, so a repeated watcher event asks nothing again.
    function conflictAt(outcome, ref, note, disk, record) {
      const prior = conflicts.get(ref.id);
      if (prior?.path === ref.path && prior.message === note && prior.record?.sha256 === record?.sha256 && prior.disk?.seq === disk?.seq) return;
      const detail = {id:ref.id, name:ref.name, path:ref.path, message:note, disk, record,
        // (Asked when the prompt is shown: a saved copy can be lost with a worker.)
        get base() { return baseless.has(ref.id) ? undefined : saved.get(ref.id); }};
      conflicts.set(ref.id, detail);
      outcome.conflicts.push(detail);
    }
    // Members leave the open project: their owners, edits, conflicts, tabs and saved cursors. The editor
    // takes them out of its project through o.uninstall, as o.install puts an outside change in.
    async function drop(ids) {
      const leaving = new Set(ids);
      for (const id of ids) {
        owners.delete(id); saved.delete(id); dirty.delete(id); conflicts.delete(id);
        acknowledgedHashes.delete(id); nativeCopies.delete(id); baseless.delete(id);
      }
      if (local.openTabs?.some(id => leaving.has(id))) setView({openTabs:local.openTabs.filter(id => !leaving.has(id))});
      const apply = () => {
        for (const list of listsOf(project)) {
          let w = 0;
          for (let i = 0; i < list.length; i++) if (!leaving.has(list[i].id)) list[w++] = list[i];
          list.length = w;
        }
      };
      if (o.uninstall) o.uninstall(project,apply,ids); else apply();
      await worker.run("forget",{ids});
    }
    // Members an outside manifest change no longer lists. A design document without unsaved edits leaves the
    // project. One with unsaved edits stays as a document added here, written back on the next save, and the
    // user may discard it (discardRemoved). A library member in use stays live, marked missing, as its parts
    // still draw (decision 103); edits to it are written back on the next save unless discarded. Either way the
    // saved cursor forgets the member, so a save writes it as new and a manifest that lists it again reads it.
    // With the draft this window leaves (switched), its library members leave too: a part placed later would name
    // one the folder does not have.
    // An edited library member's saved owner is read first, for a discard to put back.
    async function unlist(leaving, refs, outcome, switched) {
      const gone = [], forget = [], savedCopies = [];
      for (const prior of leaving) {
        const {id} = prior, row = dirty.get(id), design = authored.has(prior.kind);
        if (row?.deleted || prior.kind === "library" && (switched || !project.library.some(d => d.id === id))) { gone.push(id); continue; }
        if (design && !row) { gone.push(id); outcome.removed.push(prior.name); continue; }
        if (!design) {
          if (prior.kind !== "library") continue;
          refs.set(id,{...prior, missing:true, unlisted:true});
          if (prior.unlisted) continue;
        }
        const savedCopy = row && !design ? worker.run("savedOwner",{id}) : undefined;
        if (savedCopy) savedCopies.push(savedCopy);
        conflicts.delete(id); saved.delete(id); acknowledgedHashes.delete(id); baseless.delete(id); forget.push(id);
        if (!row) { outcome.removed.push(prior.name); continue; }
        if (design) dirty.set(id,{...row, owner:JSON.parse(JSON.stringify(owners.get(id))), name:owners.get(id).name, tableCells:new Map()});
        outcome.edited.push(removalNotice(id,prior.name,savedCopy));
      }
      await Promise.all([forget.length && worker.run("forget",{ids:forget}), gone.length && drop(gone), ...savedCopies]);
    }
    // Keep the displayed notice tied to this session, draft and edit. A newer
    // edit to the same owner needs a fresh question, a replacement gets none.
    // savedCopy: a library member's saved owner (unlist), which a discard puts back.
    const removals = new WeakMap();
    function removalNotice(id,name,savedCopy) {
      const notice = Object.freeze({id,name});
      removals.set(notice,{current:savedReview(),row:dirty.get(id),savedCopy});
      return notice;
    }
    function reviewRemoved(notice) {
      const review = removals.get(notice);
      if (!review?.current()) return null;
      const {id} = notice, row = dirty.get(id), ref = member(id);
      if (!row?.owner || row.deleted || row.owner !== review.row.owner || ref && !ref.unlisted) return null;
      return row === review.row ? notice : removalNotice(id,row.name || notice.name,review.savedCopy);
    }
    // A discarded design document leaves the project. A discarded library member goes back to its saved owner and stays
    // unlisted with no saved cursor, as one removed outside Waffle with no edits here does: a save writes it back only
    // while a part here uses it, or once it is edited again.
    async function discardRemoved(notices, current) {
      const reviewed = () => (!current || current()) && notices.every(n => reviewRemoved(n) === n);
      const discarding = writeQueue.then(async () => {
        if (!reviewed()) return null;
        const definitions = await Promise.all(notices.map(n => removals.get(n).savedCopy));
        if (!reviewed()) return null;
        const removed = notices.map(n => n.id);
        const design = removed.filter(id => !member(id));
        for (const id of removed) dirty.discard(id);
        for (const definition of definitions) if (definition) {
          install(definition,true);
          saved.delete(definition.id);
          notify("loaded",{id:definition.id,kind:definition.kind,purpose:"disk"});
        }
        if (design.length) {
          await drop(design);
          notify("loaded",{kind:"project",purpose:"disk"});
        }
        tell({});
        notify("dirty");
        return removed.length;
      });
      writeQueue = Promise.allSettled([discarding]);
      return discarding;
    }
    // Seal the old journal in the same turn that publishes a revisioned read.
    // Waiting for the worker or the lease would expose old Undo steps on the
    // new design, then erase any legitimate edits made there during the wait.
    // Returns whether it sealed: a project without revisions keeps its Undo.
    function sealRead(followed) {
      if (!(followed || project.revision || project.revisions?.length || savedWorking || savedRevisions.length)) return false;
      if (parked) pendingSeal = true;
      else notify("outside",{notice:"",edited:[],conflicts:[],read:true});
      return true;
    }
    function tell({removed = [], edited = [], conflicts: raised = [], sealing, followed, notes = []}) {
      const again = saveAgain; if (!followed) saveAgain = false;
      if (o.lostSteps?.() && !sealing && !followed) notes.push("Some of your changes can no longer be undone: the same objects changed outside Waffle.");
      if (!removed.length && !edited.length && !raised.length && !sealing && !notes.length) return;
      const notice = [!removed.length ? "" : removed.length === 1 ? removed[0] + " was removed from the project outside Waffle." :
        removed.length + " documents were removed from the project outside Waffle: " + removed.join(", ") + ".", ...notes,
        sealing && !followed ? "Changes saved in another window are open here. Undo starts again from this point." + (again ? " Save again to keep your changes." : "") : ""]
        .filter(Boolean).join(" ");
      if (notice || edited.length || raised.length) notify("outside",{notice, edited, conflicts:raised});
    }
    // Batch notices and prompts once per reload, independently of the journal boundary.
    let synchronizing = false, pendingSync = 0;
    // Files that changed while a worker was replaced are read again (restoreWorker), and that read can lose the next worker.
    // So a cause from outside (a change on disk, a save, a copy, an answer) allows one read of the whole folder, whoever
    // makes it and however it ends: "free", then "owed" while the window's own waits, then "spent". What a restart finds
    // after that stays in baseless, for the next reload.
    let wholeRead = "free";
    const outsideCause = () => { if (wholeRead === "spent") wholeRead = "free"; };
    function oweRead() {
      if (wholeRead !== "free") return;
      wholeRead = "owed";
      synchronizeUnattended([],true,{own:true,owed:true});
    }
    // The changed files a worker was lost on twice, by ID, with why. Only a reload for them or for the whole folder, asked
    // for from outside, tries the same bytes again.
    const unreadable = new Map();
    const someOf = names => names.length > 4 ? names.slice(0,3).join(", ") + " and " + (names.length - 3) + " more" : names.join(", ");
    const unread = rows => someOf(rows.map(row => row.name)) + " changed on disk, or could not be read. This window still shows the earlier version. " +
      "Save your other work, then reopen the project to read " + (rows.length === 1 ? "it" : "them") + " again. " + rows[0].reason;
    async function reload(paths, uncertain, review) {
      if (closed || review?.owed && wholeRead !== "owed") return;
      const outcome = {removed:[], edited:[], conflicts:[], sealing:false, followed:false, notes:[], unread:[]}, wanted = new Set(paths);
      if (!review) if (uncertain) unreadable.clear(); else for (const path of paths) unreadable.delete(byPath(path)?.id);
      if (uncertain) wholeRead = "spent"; else for (const id of baseless) if (member(id)) wanted.add(member(id).path);
      synchronizing = true;
      try {
        // A lazy read commits its saved cursor when it releases the lease.
        // Finish installation and commit before staging a different revision.
        if (hydrating.size) await Promise.all(hydrating);
        await throughRestart(() => reloadInto(outcome, paths, wanted, uncertain, review));
      } finally { synchronizing = false; tell(outcome); }
      if (outcome.unread.length) throw Error(unread(outcome.unread));
    }
    // The open draft is a fact of the folder. When the folder's open revision is no longer the one this window has open
    // (another window opened a parked draft, started one, started from a revision, released and started the next,
    // deleted one, or anything else, and saved), this window follows it, always the same way: everything it holds that
    // is not saved is kept as drafts (the open draft's unsaved edits, with its notes, and every draft it made or parked
    // again and did not save, with its chunks); its unsaved relabels, status changes and deletes give way to the
    // folder's list, and the message says so; nothing the folder holds is removed. Then it shows the folder's state as
    // saved, Undo stops there, and one message says what happened and where each piece of its work went. A window that
    // cannot plan its unsaved edits (a document not read yet) keeps its state and will not save over the folder's
    // (switchedAway): Save a copy keeps the edits.
    let switchedAway = null, savedWorking = null, heldChunks = null, heldUnsaved = null, saveAgain = false, followAnyway = false;
    const nameOf = path => [...membership.values()].find(ref => ref.path === path)?.name ?? path;
    const openHere = () => typeof project.revision === "object" && WaffleRevisionRecord.working(project);
    // This window's open revision is not the one it last saw saved (a draft opened, started or released here, unsaved).
    const unsavedHere = () => !sameState(draftState(project),draftState({id:project.id,revision:savedWorking}));
    // The folder's own copy of a revision (its boardRevision setting and packs in this manifest record), as the bytes of
    // a member and as a design: a follow takes from it the members this window has not read of the draft it had open.
    async function folderCopy(reader, next, id, R) {
      if (!id) return null;
      const entry = next.project.revisions?.find(row => row.id === id);
      if (!entry) return null;
      const refs = next.revisionPacksOf?.[id] || [], records = [];
      for await (const [,file,error] of readFiles(reader,refs.map(packFile))) { if (error) throw error; records.push(file); }
      const {store} = await worker.run("revisionPacks",{refs,records}), documents = new Map(), {files} = R.decode(store, entry.root);
      // (A document by its ID: another one can have its path there.)
      const design = R.designOf({...next.project,revisionStore:store}, id, undefined, documents);
      return {design, bytes:path => { const ref = byPath(path); return docs.has(ref?.kind) ? documents.get(ref.id)?.bytes : files.get(path); }};
    }
    async function prepareFollow(reader, next, R) {
      const there = WaffleRevisionRecord.working(next.project);
      if (closed) throw stopped();
      notify("commit-pending",{}); // (text typed into a field and not committed yet becomes an edit first)
      const here = openHere();
      // (An open draft the folder holds released, or as anything but this draft, is no longer this window's open draft;
      // nor is a design without revisions here once the folder has them. An outside change of the design while this
      // window has its own revision change unsaved is followed too: its documents cannot be merged with the folder's.)
      if (!unsavedHere() && (sameState(draftState(project),draftState(next.project)) ||
        here?.id && here.status !== "draft" && here.id === WaffleRevisionRecord.workingId(next.project))) return null;
      // Editor drafts are outside the design snapshot. Let them commit or
      // discard on their own revision, without holding a lease while they wait.
      const pending = (held = o.holding?.(), first = "Finish editing " + held + ", then save to follow it.") => {
        if (!held) return false;
        const message = "Another window changed the board revision. " + first;
        switchedAway = {pending:message};
        notify("diagnostic",{path:manifestPath,message});
        return true;
      };
      if (pending()) return {held:true};
      // A manifest-only edit (variants, project name or notes) also belongs to the draft.
      const edited = dirty.size > 0 || !!sharedEdit || !!here && !same(here, savedWorking);
      const leftOut = [];
      let files = null, unplanned = null;
      if (edited && (!here || here.status === "draft")) {
        try { files = await designFiles({}, {unread: async paths => {
          const copy = await folderCopy(reader, next, here?.id, R), files = {};
          for (const path of paths) { const bytes = copy?.bytes(path); if (bytes) files[path] = {bytes}; }
          // (Save a copy from a window that kept its draft: what it never read of it is nowhere now, and the folder's
          // file of that name is another draft's: the kept draft leaves it out, and the message says so.)
          const omit = followAnyway ? paths.filter(path => !files[path]) : [];
          leftOut.push(...omit.map(nameOf));
          return {files, omit, design: copy?.design};
        }}); }
        catch (error) { /* silent: probe (a document not read yet: this window keeps its state instead, said below) */ unplanned = error; }
        if (closed) throw stopped();
        // (The person gives one another name, and the next save follows.)
        if (unplanned?.code === "duplicate-name" && pending(true,unplanned.message + " Then save again.")) return {held:true};
        if (!files) {
          switchedAway = {letter: there?.letter ?? "?", here: here?.letter ?? "?"};
          notify("diagnostic",{path:manifestPath,message:"Another window " + (there?.letter ? "opened Rev " + there.letter + " and saved" : "saved the project") +
            ". This window still shows " + (here ? "Rev " + here.letter : "its design") + " with your unsaved edits, and will not save over the project: use Save a copy to keep them." +
            (unplanned?.message ? " (" + unplanned.message + ")" : "")});
          return {held: true};
        }
      }
      // Finish every read before replacing any live owner. An edit during the
      // snapshot or restoration belongs in the same draft, so capture it again.
      const restoring = [], dropping = [];
      // (What followed here goes back as well: the folder can have this design released as it was saved.)
      for (const id of new Set([...dirty.keys(),...followedBoards()])) {
        if (!saved.has(id)) dropping.push(id);
        else {
          const result = await worker.run("savedOwner",{id});
          if (result) restoring.push(result);
          else if (!baseless.has(id)) throw Error("The saved document is no longer available.");
        }
      }
      if (closed) throw stopped();
      if (pending()) return {held:true};
      return {R, here: here ? clone(here) : null, there, files, restoring, dropping,
        pending, leftOut, local:clone(project.revisions || []), base:clone(savedRevisions)};
    }
    // The watcher often delivers one changed document. Its bytes came in with
    // the manifest under this same lease, including for a draft switch.
    const readMember = (reader,path) => reader.paired?.path === path ? reader.paired : reader.read([path]).then(rows => rows[0]);
    // Each member with its bytes, in order. Library files are small and can number in the thousands: they are read in
    // groups, for a host answers one read of many far sooner than many reads. A document is read alone, as it can be large.
    async function* readMembers(reader, refs) {
      let group = [];
      const flush = async () => {
        const part = group;
        group = [];
        const records = part.length > 1 ? await reader.readBatch(part.map(ref => ref.path)) :
          part.length ? [await readMember(reader,part[0].path)] : [];
        return part.map((ref,i) => [ref,records[i]]);
      };
      for (const ref of refs) {
        if (ref.kind === "library") { group.push(ref); if (group.length === 64) yield* await flush(); continue; }
        yield* await flush();
        yield [ref,await readMember(reader,ref.path)];
      }
      yield* await flush();
    }
    // The draft this window last saw open in the folder, as saved there, when it is parked here.
    async function savedOpen(R, local) {
      if (R.isDraft(savedWorking) && local.some(r => r.id === savedWorking.id))
        return {record:savedWorking,files:await worker.run("followDesign",{previous:true})};
    }
    // Prepare the incoming owners and park the outgoing work in a private copy. The worker
    // keeps its original saved cursors until the final edit check, so retries see the same base.
    async function stageFollow(reader, next, plan) {
      const {R, here, files, local, there} = plan;
      const incoming = new Map(plan.restoring.map(result => [result.id,result]));
      const members = new Map(next.members.map(ref => [ref.id,ref]));
      const stagedReader = {...reader,members,incoming}, found = new Set();
      const held = [...members.values()].filter(ref => owners.has(ref.id) && !ref.unlisted && (authored.has(ref.kind) || ref.kind === "library"));
      for await (const [ref,row] of readMembers(reader,held)) {
        const base = saved.get(ref.id);
        // An unchanged file can also have returned. Retire its missing-file
        // conflict only if this entire follow commits.
        if (conflicts.has(ref.id)) found.add(ref.id);
        if (row.sha256 === base?.sha256 && ref.path === base.path) continue;
        const disk = await worker.run("owner",{record:row,ref,stage:true});
        incoming.set(ref.id,disk);
      }
      // Prepare against the incoming manifest, including new definitions and nested
      // drawing/panel sources. No dependency is installed into the outgoing draft.
      for (const value of [...incoming.values()]) if (members.has(value.id)) await prepareRead(stagedReader,value,"disk");
      const disk = next.project.revisions || [], refs = next.revisionPacks || [], packsOf = next.revisionPacksOf || {};
      const read = await readPacks(reader,refs,disk);
      const target = {id:project.id, revision:next.project.revision, revisionStore:{...read.store,...heldChunks,...project.revisionStore},
        revisionAssets:{...project.revisionAssets},revisionsUnavailable:next.project.revisionsUnavailable};
      const merged = R.reconcile({project:target,base:savedRevisions,disk,local,previous:await savedOpen(R,local),follow:true,working:there,here:here?.id});
      target.revisions = merged.list;
      checkPacks(R,target,target.revisionStore,read,packsOf);
      const current = files && await worker.run("followDesign");
      const base = savedRevisions.find(r => r.id === here?.id);
      const open = files && R.keepDraft(target,files,{record:here,base,also:[current]});
      if (base && !open && !merged.list.some(r => r.id === base.id)) merged.gone.push(base);
      if (!Object.keys(target.revisionAssets).length) delete target.revisionAssets;
      for (const k of merged.kept) R.raiseMark(target,k.entry.letter);
      Object.assign(plan,{incoming,found,target,merged,open,packs:read.packs,kept:merged.kept,dropped:merged.dropped});
    }
    // Whether a document this window reads differs on disk from its saved copy (an outside change of the design).
    async function documentsMoved(reader, wanted, uncertain) {
      const refs = [...membership.values()].filter(ref => (uncertain || wanted.has(ref.path)) &&
        (authored.has(ref.kind) || ref.kind === "library") && !ref.unlisted && owners.has(ref.id));
      try {
        for await (const [ref,record] of readMembers(reader,refs)) {
          const base = saved.get(ref.id);
          if (record && (record.sha256 !== base?.sha256 || ref.path !== base?.path)) return true;
        }
      } catch (error) { if (closed || error?.name === "AbortError") throw error; return true; } // (missing: the reload's own loop says so)
      return false;
    }
    // A choice answers only the conflict that was shown, on both sides. A new
    // save or a local edit while the prompt was open needs a fresh decision.
    function mergeSettings(outcome, next, R, sha256, review) {
      const prior = conflicts.get(project.id);
      const choice = prior && review?.conflict === prior && prior.record.sha256 === sha256 &&
        prior.disk.seq === sharedEdit.seq && review.choice;
      const draft = R && R.reconcileWorking(savedWorking,project.revision,next.project.revision,choice === "disk");
      const {keep,conflicts:fields} = next.edits;
      const overlap = fields.concat(draft?.conflicts || []);
      if (overlap.length && !choice) {
        const note = "Both windows changed " + overlap.join(", ") + ". Choose which version to keep for these settings. Other edits will be combined.";
        conflictAt(outcome,{id:project.id,name:project.name,path:manifestPath},note,{kind:"project",seq:sharedEdit.seq},{sha256});
        return false;
      }
      if (choice && choice !== "disk") keep.push(...fields);
      next.working = draft?.working;
      next.preferDisk = choice === "disk";
      return true;
    }
    // wanted: the paths to read, with those a new project file adds (kept when this begins again).
    async function reloadInto(outcome, paths, wanted, uncertain, review) {
      if (switchedAway?.pending) uncertain = true;
      let switched = null;
      const commits = [];
      await withLease({purpose:"disk"}, async reader => {
        // (A file that was changed while the worker was lost can be back as it was.)
        const away = [...baseless].filter(member), still = away.length && await restoreMembers(worker,reader,away.map(asHeld));
        for (const id of away) if (!still.has(id)) baseless.delete(id);
        // A document event can precede a replacement manifest or the first revision.
        // Pin the manifest on every reload, batching a lone changed owner with it.
        const paired = !uncertain && wanted.size === 1 && byPath(paths[0]);
        let record;
        if (paired && owners.has(paired.id) && !paired.unlisted) {
          try { [record,reader.paired] = await reader.read([manifestPath,paired.path]); }
          catch (error) {
            // Some hosts reject the entire request for a missing member. Read
            // separately below so a missing document still reaches conflict review.
            if (closed || error.name === "AbortError" || error.message === unexpectedModelProof) throw error;
          }
        }
        if (!record) [record] = await reader.read([manifestPath]);
        const moved = record.sha256 !== manifestHash;
        // Stage the saved manifest even for a document-only change that makes us
        // leave an unsaved draft. Its settings must leave with its documents.
        let next, R, merged, localWorking;
        if (moved || unsavedHere() && await documentsMoved(reader, wanted, uncertain)) {
          for (;;) {
            const before = dirty.seq;
            let ready = false;
            try {
              const local = sharedEdit && !unsavedHere() ? sharedEdit.value : undefined;
              next = await worker.run("manifest",{record,held:Object.keys(project),stage:true,local});
              if (closed) throw stopped();
              if (next.project.id !== project.id) {
                const pending = "This folder now contains a different project. Restore the original folder before saving.";
                switchedAway = {pending};
                notify("diagnostic",{path:manifestPath,message:pending});
                return;
              }
              R = (next.project.revision || savedWorking || openHere() || savedRevisions.length ||
                next.project.revisions?.length || project.revisions?.length) && await revisionModel();
              switched = await prepareFollow(reader,next,R);
              if (switched?.held) return;
              if (before !== dirty.seq) continue;
              if (switched) {
                await stageFollow(reader,next,switched);
                if (closed) throw stopped();
                notify("commit-pending",{});
                if (switched.pending()) return;
              }
              // (A revision kept from here can take another label, which its snapshot names too.)
              if (!switched && R && !same(project.revisions || [],savedRevisions)) await readRevisions({lease:reader,base:manifestHash});
              if (closed) throw stopped();
              if (before !== dirty.seq) continue;
              if (!switched && next.edits && !mergeSettings(outcome,next,R,record.sha256,review)) return;
              localWorking = next.working ?? next.project.revision;
              merged = switched ? switched.merged : R ? R.reconcile({project,base:savedRevisions,disk:next.project.revisions || [],
                local:clone(project.revisions || []),working:localWorking,here:localWorking?.id}) : {list:[],kept:[],gone:[]};
              ready = true;
              break;
            } finally {
              if (!ready) await worker.run("endFollow",{accept:false});
            }
          }
        }
        // (Undo can bring this window back to the folder's draft, or the folder back to what this window read: nothing is
        // left to follow.)
        if (next || uncertain || !unsavedHere()) switchedAway = null;
        conflicts.delete(project.id);
        // No await from the edit check through the entire live swap, including removals.
        if (switched) {
          switched.moved = moved;
          for (const [id, conflict] of conflicts) if (conflict.disk || switched.found.has(id)) conflicts.delete(id);
          dirty.clear();
          giveUpSettings();
          if (switched.dropping.length) commits.push(drop(switched.dropping));
        }
        if (next) {
          const refs = indexMembership(next.members), leaving = [];
          for (const prior of membership.values()) {
            const ref = refs.get(prior.id);
            if (!ref) leaving.push(prior);
            // A member listed again after it was unlisted is read again: its saved cursor was forgotten.
            else if (ref.path !== prior.path || ref.name !== prior.name || prior.unlisted) wanted.add(ref.path);
          }
          membership = refs; manifestHash = record.sha256; manifestFile = [record]; newer = next.newer; readOnly ||= next.readOnly;
          // A document added or restored here that is listed on disk without a saved cursor enters outside-change review.
          for (const ref of refs.values()) if (unreadListedDoc(ref.id) && dirty.has(ref.id)) wanted.add(ref.path);
          commits.push(unlist(leaving, refs, outcome, switched));
          formatDiagnostic = next.formatDiagnostic;
          if (formatDiagnostic) notify("diagnostic",{path:manifestPath,message:formatDiagnostic});
          const {documents,library,...settings} = next.project; void documents; void library;
          // The project's manifest fields become the manifest's: one it no longer carries is gone here too.
          // (Revisions this window found unreadable in its packs stay so until the packs are read again.)
          const unread = (project.revisionsUnavailable || []).filter(x => x.id);
          const folderRevisions = next.project.revisions || [];
          // (A parked draft another window opened is the folder's open draft now, not gone.)
          const gone = merged.gone.filter(r => r.id !== WaffleRevisionRecord.workingId(next.project));
          const keep = new Set(switched ? [] : next.edits?.keep);
          const apply = () => {
            // Packs saved by someone else: the chunks read from the old list are read again from the new one.
            // (Chunks made here and not saved are held, and join the store when it is read again.)
            if (JSON.stringify(next.revisionPacks) !== JSON.stringify(revisionPacks)) {
              // (The chunks no old pack holds are told apart first, while the old pack index still says which.)
              if (project.revisionStore) { heldUnsaved = unsavedChunks(); heldChunks = {...heldChunks,...project.revisionStore}; }
              revisionPacks = next.revisionPacks || []; revisionPacksOf = next.revisionPacksOf || {}; packIndex = null;
              delete project.revisionStore;
            }
            // A draft of this window that another window's save made take another label: said once, with its new label.
            if (!switched) for (const k of merged.kept) if (k.entry.letter !== k.was)
              outcome.notes.push("Your draft Rev " + k.was + " is Rev " + k.entry.letter + " now: another window saved a draft labelled " + k.was + ".");
            for (const key of keep) delete settings[key];
            for (const key of next.removed) if (!keep.has(key)) delete project[key];
            assign(project,settings,2);
            if (sharedEdit && localWorking) {
              project.revision = localWorking;
              // (A label given here to the open draft that the folder's list has meanwhile: the next label.)
              const taken = (project.revisions || []).some(r => r.id !== localWorking.id && String(r.letter).toUpperCase() === String(localWorking.letter).toUpperCase());
              if (taken && localWorking.status === "draft") project.revision = {...localWorking, letter: R.nextLetter({...project, revisions: merged.list})};
            }
            if (switched) {
              const {target,packs} = switched;
              for (const key of ["revision","revisions","revisionsUnavailable","revisionStore","revisionAssets"]) {
                const value = target[key];
                if (value && (!Array.isArray(value) || value.length)) project[key] = value;
                else delete project[key];
              }
              packIndex = packs;
              heldChunks = heldUnsaved = null;
              WaffleRevisionRecord.follow(project);
              outcome.followed = true;
            } else {
              if (merged.list.length) project.revisions = merged.list; else delete project.revisions;
              const readable = new Set(folderRevisions.map(r => r.id));
              const away = [...(next.project.revisionsUnavailable || []),...(project.revisionStore ? unread.filter(x => readable.has(x.id)) : [])];
              if (away.length) project.revisionsUnavailable = away; else delete project.revisionsUnavailable;
            }
          };
          const frozen = WaffleRevisionRecord.locked(project), ids = [...refs.keys()];
          // (Lists put in another order there are so here, but for one with a move here that is not saved.)
          const stale = listsOf(project).filter(list => !list.some(d => dirty.get(d.id)?.moved) && arrange(list.slice(),ids));
          const enterAll = () => { apply(); for (const list of stale) arrange(list,ids); };
          if (o.installSettings) o.installSettings(project,enterAll,stale.length > 0); else enterAll();
          // (A released design another window made a draft of: its boards arrive again, for their dimensions to follow.)
          if (frozen && !WaffleRevisionRecord.locked(project)) for (const doc of project.documents)
            if (doc.kind === "pcb" && saved.has(doc.id)) install({...saved.get(doc.id),owner:clone(doc)},true);
          if (switched) for (const result of switched.incoming.values()) if (membership.has(result.id)) install(result,true);
          savedRevisions = clone(folderRevisions); savedWorking = clone(next.project.revision ?? null);
          const group = sharedEdit?.group;
          // (The folder's settings were chosen, or a revision of this window did not stay as it was here.)
          if (!switched && (next.preferDisk || merged.dropped?.length)) giveUpSettings();
          if (keep.size || !same(project.revisions || [],savedRevisions) || !same(project.revision ?? null,savedWorking))
            sharedEdit = {value:projectSettings(project),seq:dirty.next(),group};
          else sharedEdit = null;
          // (In a follow, said in its message: another window deleted it.)
          if (gone.length && switched) switched.gone = gone;
          else if (gone.length) outcome.notes.push("The saved project no longer has Rev " + gone.map(r => r.letter).join(", Rev ") +
            " (removed in another window or outside Waffle). " + (gone.length === 1 ? "It is" : "They are") + " gone from this window too.");
          commits.push(worker.run("endFollow",{accept:true,switched:!!switched}));
          outcome.sealing ||= sealRead(outcome.followed);
          if (switched && sharedEdit) notify("dirty");
          notify("loaded",{kind:"project",purpose:"disk"});
          if (switched) for (const {id,kind} of switched.incoming.values()) if (membership.has(id)) notify("loaded",{id,kind,purpose:"disk"});
        }
        await Promise.all(commits);
        if (switched) return;
        for (const ref of membership.values()) {
          if ((!uncertain && !wanted.has(ref.path)) || (!authored.has(ref.kind) && ref.kind !== "library") || ref.unlisted) continue;
          const base = saved.get(ref.id), prior = conflicts.get(ref.id);
          if (closed) return;
          if (unsavedHere() && (!prior || prior.disk)) continue;
          if (!owners.has(ref.id) && !(unreadListedDoc(ref.id) && (dirty.has(ref.id) || conflicts.has(ref.id)))) { delete ref.missing; continue; }
          let record;
          try { record = await readMember(reader,ref.path); }
          catch (error) {
            if (closed || unsavedHere()) return;
            ref.missing = true;
            // The prompt's words (folder-project-ui.js askMissing): Restore with a saved copy, Locate, and Cancel.
            conflictAt(outcome, ref, ref.name + " is missing on disk. " + (base && !baseless.has(ref.id) ? "Restore the saved copy, or locate the document if it moved." :
              "Locate the document if it moved.") + " Cancel keeps this copy open.");
            continue;
          }
          if (closed) return;
          // The file is back (a Git checkout, a copy put back): its missing conflict is over.
          if (prior && !prior.disk) { conflicts.delete(ref.id); delete ref.missing; }
          if (!record || unsavedHere()) continue;
          if (record.sha256 === hashOf(ref.id) && ref.path === (base?.path ?? ref.path)) {
            // Another save can undo the change while its prompt is still open.
            if (prior?.disk) {
              conflicts.delete(ref.id);
              await worker.run("dropExternal",{id:ref.id});
            }
            continue;
          }
          // The disk version already waiting for review: a repeated event reads it again for nothing (while the edits
          // it waits on are still there: once Undo took them back, the disk version is installed as any other).
          if (prior?.disk && prior.record?.sha256 === record.sha256 && prior.path === ref.path && dirty.has(ref.id)) continue;
          if (parked) { changedPaths.add(ref.path); continue; }
          if (unreadable.get(ref.id)?.sha256 === record.sha256) continue;
          // Undo may change the working revision while a document or one of its
          // dependencies is decoding. Keep both the worker and editor cursors
          // private until we know the saved draft still owns this read.
          await diskRead(reader, async (staged,finish) => {
            const disk = await worker.run("owner", {record,ref,install:false,readToken:staged.readToken});
            if (closed || unsavedHere()) return;
            if (!parked && !dirty.has(ref.id)) await prepareRead(staged,disk,"disk");
            if (closed || unsavedHere()) return;
            if (parked) { changedPaths.add(ref.path); return; }
            const conflict = dirty.has(ref.id) ? ref : undefined;
            await finish(disk,conflict,incoming => {
              if (closed || unsavedHere()) return false;
              if (parked) { changedPaths.add(ref.path); return false; }
              if (!!conflict !== dirty.has(ref.id)) {
                synchronizeUnattended([ref.path],false,{own:true});
                return false;
              }
              if (conflict) {
                conflictAt(outcome, ref, ref.name+" changed on disk while you have unsaved changes.", disk, record);
                return true;
              }
              for (const result of incoming.values()) install(result,true);
              conflicts.delete(ref.id);
              delete ref.missing;
              outcome.sealing ||= sealRead(outcome.followed);
              for (const {id,kind} of incoming.values()) notify("loaded",{id,kind,purpose:"disk"});
              return true;
            });
          }).catch(error => {
            // (The others are read all the same, and reload says which were not.)
            if (error.code !== "worker-stopped") throw error;
            const row = {name:ref.name,sha256:record.sha256,reason:error.cause.message};
            unreadable.set(ref.id,row);
            outcome.unread.push(row);
          });
        }
      });
      if (!outcome.followed) return;
      const {open,there,leftOut,base:before} = switched, said = [];
      const event = !switched.moved ? "Another window saved changes to the design while your change of revision here was not saved yet. This window now shows the project as saved." :
        !there ? "Another window saved the project with no revision open. This window now shows it as saved." :
        "Another window " + (before.some(r => r.id === there.id) ? "opened Rev " + there.letter : there.status === "draft" ? "started Rev " + there.letter : "released Rev " + there.letter) +
        " and saved. This window now shows Rev " + there.letter + ".";
      if (open) said.unshift("Your unsaved edits" + (switched.here ? " to Rev " + switched.here.letter : "") +
        (open.letter === switched.here?.letter ? " are kept in that draft, parked." : " are kept as a new draft, Rev " + open.letter + "."));
      for (const k of switched.kept || []) said.push("Your " + (k.entry.status === "draft" ? "draft" : "revision") + " Rev " + k.was + (k.entry.letter === k.was ? " is kept." :
        " is kept as Rev " + k.entry.letter + " (the Rev " + k.was + " in the list is the other window's)."));
      if (switched.gone?.length) said.push("Another window deleted Rev " + switched.gone.map(r => r.letter).join(", Rev ") + ", so " + (switched.gone.length === 1 ? "it is" : "they are") + " gone here too.");
      const undone = {delete: x => "Rev " + x.letter + " is back: deleting it here was not saved.", relabel: x => "Rev " + x.letter + " keeps its saved label: the new label here was not saved.",
        "status change": x => "Rev " + x.letter + " keeps its saved status: the change here was not saved."};
      for (const x of switched.dropped || []) said.push(undone[x.what](x));
      if (saveAgain && (open || switched.kept?.length)) said.push("Save again to keep them in the project.");
      if (leftOut.length) said.push("This window had not opened " + leftOut.join(", ") + ", and the project no longer has " +
"its copy from your draft, so the kept draft does not include " + (leftOut.length === 1 ? "it." : "them."));
      saveAgain = false;
      notify("revision-switched",{opened:there?.letter ?? null,from:switched.here?.letter ?? null,kept:open?.letter ?? null,message:[event,...said].join(" ")});
    }
    // review: {conflict, choice} answers the settings prompt; {own}: this window reads by itself (oweRead).
    function synchronize(paths, uncertain = false, review) {
      if (!review?.own) outsideCause();
      const timing = globalThis.WaffleDiagnostics?.performance?.queue("project","sync");
      const work = latestRead.then(() => writeQueue).then(() => {
        if (!timing) return reload(paths, uncertain, review);
        timing.start();
        return reload(paths, uncertain, review).then(result => {
          timing.ready();
          timing.end("completed");
          return result;
        }, error => {
          timing.end(error?.name === "AbortError" ? "cancelled" : "failed");
          throw error;
        });
      }, error => {
        timing?.end(error?.name === "AbortError" ? "cancelled" : "failed");
        throw error;
      });
      // Includes reloads waiting behind writes. An irreversible folder handoff
      // must not race an install already queued for the previous grant.
      pendingSync++;
      const result = work.finally(() => { pendingSync--; });
      latestRead = Promise.allSettled([result]);
      return result;
    }
    // A caller that waits for synchronize reports its failure. Nobody waits for these reads, so they report their own (one
    // that this window owed does not say again what was just said).
    let reported = null;
    function synchronizeUnattended(paths, uncertain, review) {
      synchronize(paths,uncertain,review).then(() => { reported = null; }, e => {
        const message = located(e);
        if (e.name === "AbortError" || review?.owed && message === reported) return;
        reported = message;
        notify("diagnostic",{path:e.path,message});
      });
    }
    function watched(event) {
      const m = event.detail;
      if (m?.grant !== grant || closed || m.seq <= lastEvent) return;
      lastEvent = m.seq ?? lastEvent;
      for (const path of m.paths || []) {
        changedPaths.add(path);
        if (path.startsWith("assets/") && sha.test(path.slice(7))) {
          assets.delete(path.slice(7));
          worker.run("invalidateAsset",{sha256:path.slice(7)}).catch(() => {});
        }
      }
      overflow ||= !!m.overflow;
      if (m.status === "conflict" || m.status?.state === "conflict") {
        if (parked) { pendingJournalConflict = m.status; return; }
        notify("diagnostic",{message:"Saved, external conflict. The durable changes were retained for recovery."});
        notify("journal-conflict",m.status);
        return;
      }
      if (parked || m.status === "applying" || m.status?.state === "applying" || refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        if (parked || closed) return;
        const paths = [...changedPaths], all = overflow;
        changedPaths.clear(); overflow = false;
        if (paths.length || all) synchronizeUnattended(paths,all);
      });
    }
    async function resolveConflict(id, choice) {
      const conflict = conflicts.get(id);
      if (!conflict?.disk) throw Error("Locate the missing document or save a copy before changing it.");
      if (id === project.id) {
        if (choice !== "keep" && choice !== "disk") throw Error(conflict.message);
        await synchronize([],true,{conflict,choice});
        if (closed || conflicts.has(id)) throw Error("The project settings changed during review. Review them again.");
        notify("dirty");
        return true;
      }
      const {row,check} = documentReview(id);
      // Recheck even if the host hasn't delivered its latest watcher event yet.
      await synchronize([conflict.path]);
      check();
      if (conflicts.has(project.id)) throw Error("Resolve the project settings conflict first.");
      // Keep the worker cursor and dependencies private until the choice is
      // still valid after the last worker reply. A failed lease accepts nothing.
      await withLease({purpose:"disk",hydrate:true}, async reader => {
        check();
        const change = row ? captureChange(row) : null;
        const result = await worker.run("resolveExternal",{id,choice,change});
        if (result.conflicts) throw Error("Both versions changed the same records. Choose which version to keep after reviewing "+result.conflicts.join(", ")+".");
        await diskRead(reader, async (staged,finish) => {
          await prepareRead(staged,result,"disk");
          check();
          await worker.run("acceptExternal",{id,readToken:staged.readToken,sha256:conflict.record.sha256});
          check();
          await finish(result,undefined,incoming => {
            check();
            for (const value of incoming.values()) {
              if (value.id !== id && ownerHere(value.id)) continue;
              install(value,true);
              reader.accepted(value.id,{id:value.id,kind:value.kind,purpose:"disk"});
            }
            if (choice === "disk") dirty.delete(id);
            // (A document that came back whole is now the merged one.)
            else if (row?.owner) dirty.set(id,{...row,owner:clone(incoming.get(id).owner),put:new Map(),remove:new Set()});
            conflicts.delete(id); delete member(id)?.missing;
            tell({followed:sealRead()});
            return true;
          });
        });
      });
      notify("dirty");
      return true;
    }
    async function restoreMissing(id,bytes) {
      if (readOnly) throw Error("This Waffle folder is read-only.");
      const conflict = conflicts.get(id), ref = member(id);
      if (!conflict || conflict.disk || !ref?.missing) throw Error("The document must still be missing.");
      const restoring = writeQueue.then(async () => {
        await Promise.all(readers);
        if (closed || conflicts.get(id) !== conflict) throw Error("The folder changed. Review it again.");
        const entry = await worker.run("restoreMember",{id,bytes}), landed = await beforeCommit();
        notify("write-start");
        try {
          const reply = await host.folderCommit({grant,projectId:project.id,manifest:manifestPath,plan:[entry]});
          if (!reply?.saved) throw Error("The document could not be restored.");
          conflicts.delete(id); delete ref.missing;
        } finally {notify("write-stop"); landed();}
      });
      writeQueue = restoring.catch(() => {});
      await restoring;
      await synchronize([ref.path]);
      return true;
    }
    async function resolveGitOwner(id, path, prepare, verify) {
      const apply = writeQueue.then(async () => {
        await Promise.all(readers);
        if (closed || readOnly || sharedEdit || dirty.has(id))
          throw Error("Save the project settings and any edits to this document before resolving its Git conflict.");
        const plan = await withLease({purpose:"Git merge review",duringWrite:true}, async reader => {
          const [manifest] = await reader.read([manifestPath]);
          const [current] = await reader.read([path], {optional:true});
          return prepare(manifest,current);
        });
        await verify();
        if (closed || readOnly || sharedEdit || dirty.has(id))
          throw Error("The project changed. Reopen merge review.");
        if (!plan.length) return;
        const landed = await beforeCommit();
        notify("write-start");
        try {
          const result = await host.folderCommit({grant,projectId:project.id,manifest:manifestPath,plan});
          if (!result?.saved) throw Error("The Git resolution could not be saved.");
        } finally {notify("write-stop"); landed();}
      });
      writeQueue = apply.catch(() => {});
      await apply;
      await synchronize([manifestPath,path]);
    }
    async function close() {
      if (closed) return;
      await writeQueue;
      await drafts?.close().catch(() => {});
      await viewWrite;
      closed = true; generation++; readAbort.abort(); foreground?.abort(); cancelBackground(); worker.close();
      globalThis.document?.removeEventListener?.("visibilitychange", power);
      globalThis.removeEventListener?.("folderChanged", watched);
      offPower?.(); listeners.clear();
      await host.folderClose?.({grant});
    }
    // The design's files as a save would leave them now (revision-store.js: a revision's snapshot): planned, never written.
    const designFiles = (...args) => throughRestart(() => plannedFiles(...args));
    async function plannedFiles(override = {}, {unread} = {}) {
      // Every change as Save All captures it: the pour certification a save computes (captureSavedCopper), and the
      // compact table edits with the full ones as their fallback.
      const own = writtenRows(), rows = withPrior(own), edited = new Set(rows.map(row => row.id));
      for (const id of baseless) if (!edited.has(id) && ownerHere(id)) rows.push({id,kind:member(id)?.kind});
      const use = rows.map(whole), copper = captureSavedCopper(own.map(whole));
      const capture = compact => use.map(row => captureWith(copper,row,compact));
      const attachments = [...staged.values()];
      let message = {changes:capture(true),attachments,lists:movedLists(rows),omit:omittedFor(use,true),manifest:{...projectSettings(project),...override}}, result;
      try { result = await worker.run("designFiles",message); }
      catch (error) {
        if (!message.changes.some(change => change.tableCells?.length) || !staleTableEdit(error)) throw error;
        message = {...message,changes:capture(false)};
        result = await worker.run("designFiles",message);
      }
      // Members of a kind this build does not know are carried by their saved bytes, read here.
      if (result.missing) {
        const opaque = {};
        await withLease({purpose:"revisions"},async reader => { for (const path of result.missing) opaque[path] = (await reader.read([path]))[0]; });
        message = {...message,opaque:Object.fromEntries(Object.entries(opaque).map(([path,record]) => [path,{...record}]))};
        result = await worker.run("designFiles",message);
        if (result.missing) throw Error("A document of this project could not be read: " + result.missing[0] + ".");
      }
      // (Members this window has not read: from unread(paths), a revision's copy of them, when the caller has one; or
      // left out, those unread(paths) names in omit. The documents they show that this window does not list, and the
      // definitions all these use, come from the same copy, its design.)
      if (result.unread) {
        const {files: given = {}, omit = [], design} = (unread ? await unread(result.unread) : null) || {};
        const missing = result.unread.filter(path => !given[path] && !omit.includes(path));
        if (missing.length) throw Error(nameOf(missing[0]) + " is not read in this window yet.");
        const ids = [...membership.values()].filter(ref => omit.includes(ref.path)).map(ref => ref.id);
        const held = design?.documents || [], documents = held.map(({id,kind}) => ({id,kind})), shown = held.filter(d => given[member(d.id)?.path]), added = [];
        for (const owner of shown) for (const id of await worker.run("workspaceReferences",{owner,documents})) {
          const d = held.find(d => d.id === id);
          if (d && !document(id) && !shown.includes(d)) { shown.push(d); added.push(d); }
        }
        const used = definitionsOf({library:design?.library,documents:shown});
        const changes = message.changes.filter(row => !removesDefinition(row) || !used.has(row.id)), here = new Set(changes.map(row => row.id));
        for (const d of design?.library || []) if (used.has(d.id) && !isListed(d.id) && !here.has(d.id)) changes.push(captureChange(newOwner(d)));
        for (const d of added) changes.push({...captureChange(newOwner(d,d.kind)),added:true});
        result = await worker.run("designFiles",{...message,changes,unread:given,omit:[...message.omit,...ids]});
        if (result.unread || result.missing) throw Error("A document of this project could not be read: " + (result.unread || result.missing)[0] + ".");
      }
      return {manifestPath:result.manifestPath,files:result.files.map(f => ({path:f.path,bytes:f.bytes})),payloads:result.payloads};
    }
    // The saved bytes of the documents a save would leave as they are: a revision's snapshot takes them (revision-store.js).
    async function savedOwners() {
      const current = savedReview();
      if (!current()) return new Map();
      const base = new Map();
      for (const {id} of project.documents) if (!dirty.has(id) && saved.has(id) && !saved.get(id).followed) base.set(id,saved.get(id));
      if (!base.size) return new Map();
      const owners = await worker.run("savedOwners",{ids:[...base.keys()]});
      // An edit, save or outside read can replace one owner within the same draft.
      if (!current()) return new Map();
      return new Map(Object.entries(owners).filter(([id]) => !dirty.has(id) && saved.get(id) === base.get(id)));
    }
    const unsaved = edits => !!edits || !!sharedEdit || !!sidecarsDirty || !!pendingDownload;
    const api = {ensureDocument,activate,focus,presented,record,save,downloadSaved,copyTo:(...args) => throughRestart(() => copyTo(...args)),copyStandalone,readLease,stageAttachment,readAsset,readModel,releaseAsset,requireClosure,verifySavedVersion,archiveSaved,metrics,close,setView,setParked,revisionStore,savedOwners,designFiles,
      savedRevisions:() => clone(savedRevisions),
      importIndexes,probeImportRecords,hasImportIndexes:() => retainedImportIndexes().length > 0,markSidecarsDirty,discardDocument,reviewRemoved,discardRemoved,restoreMissing,resolveGitOwner,prepareNativeCopy,
      listDrafts:() => drafts?.list() || Promise.resolve([]),
      draftKey:() => drafts?.scope,
      workspaceDocuments,
      flushDrafts({required = false} = {}) {
        dirty.settle();
        return required ? drafts?.checkpoint() ?? Promise.reject(Error("Private recovery is unavailable for this project.")) :
          drafts?.flush() || Promise.resolve();
      },
      configureDrafts:() => drafts?.configure(),
      resolveDraft:(offer,choice) => drafts?.decide(offer,choice),
      draftMetrics:() => drafts?.metrics(),
      noteSaveStatus() {
        const timings = lastSave;
        if (!timings) return;
        timings.statusAt = stamp();
        globalThis.requestAnimationFrame?.(() => { timings.statusFrame = stamp(); });
      },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      get project() { return project; }, get readOnly() { return readOnly; }, get closed() { return closed; }, get dirty() { return unsaved(dirty.size); },
      // As the last recorded edit left it, for the edit itself (editor.js applyChange), which leaves its own record for later.
      get recordedDirty() { return unsaved(dirty.recorded); },
      get initialDiagnostic() { return initialDiagnostic; },
      get pendingSync() { return pendingSync > 0; }, get pendingSave() { return pendingSave > 0; }, get pendingWrites() { return pendingSave; }, get localState() { return local; }, get activeId() { return activeDoc; },
      get grant() { return grant; }, get manifestPath() { return manifestPath; }, get conflicts() { return new Map(conflicts); }, synchronize, resolveConflict:(...args) => throughRestart(() => resolveConflict(...args)),
      get temporary() { return folder.temporary === true; },
      get standalone() { return folder.standalone; },
      get openedMember() { return byPath(folder.memberPath); }, memberAtPath:byPath,
      getDocumentRef: member, document,
      loadedDocument:id => docs.has(member(id)?.kind) && !dirty.deleted(id) ? owners.get(id) : undefined,
      documents: () => documentWindow(), documentWindow,
      modified: id => dirty.has(id),
      canEdit: id => !readOnly && !saved.get(id)?.readOnly && !nativeCopies.has(id) && (!folder.standalone || id === folder.standalone.id),
      ownerReady: id => !member(id) || dirty.deleted(id) || ownerReady(member(id)),
      completeFor: purpose => closureRoots(purpose).every(ownerReady),
      hasPresented: id => presentedGeneration === generation && activeDoc === id};
    try {
      const {signal} = o;
      const restore = Promise.resolve(host.folderLocalState?.({grant})).catch(() => null);
      await withLease({signal,purpose:"open",hydrate:true},async reader => {
        const [record] = await reader.read([manifestPath]);
        const [info,state] = await Promise.all([worker.run("manifest",{record}),restore]);
        local = state?.state || state || folder.localState || {};
        project = info.project; manifestPath = info.manifestPath; manifestHash = info.sha256; manifestFile = [record];
        revisionPacks = info.revisionPacks || []; revisionPacksOf = info.revisionPacksOf || {}; savedRevisions = clone(info.project.revisions || []); savedWorking = clone(info.project.revision ?? null);
        newer = info.newer; readOnly ||= info.readOnly;
        formatDiagnostic = info.formatDiagnostic;
        if (formatDiagnostic) notify("diagnostic",{path:manifestPath,message:formatDiagnostic});
        membership = indexMembership(info.members);
        const selected = api.openedMember;
        if (folder.memberPath && !selected) throw Error("The project no longer lists the selected Waffle file.");
        activeDoc = [selected?.id,local.activeDocument,info.entry].find(id => id && docs.has(member(id)?.kind)) || info.members.find(ref => docs.has(ref.kind))?.id;
        if (!activeDoc) throw Error("The project manifest has no design document.");
        if (!local.openTabs?.includes(activeDoc)) local = {...local,openTabs:[...(local.openTabs || []),activeDoc]};
        await hydrateWithin(reader,activeDoc,"visible",signal);
      });
      check(signal);
      globalThis.document?.addEventListener?.("visibilitychange", power);
      globalThis.addEventListener?.("folderChanged", watched);
      offPower = globalThis.WafflePower?.onChange?.(power);
      const service = globalThis.WaffleFolderDrafts;
      if (!readOnly && service && folder.draftScope) {
        drafts = service.bind({scope:folder.draftScope,projectId:project.id,name:() => project.name,cursor:draftCursor,snapshot:draftSnapshot,
          classify:classifyDraft,restore:restoreDraft,store:o.draftStore,atRest:o.afterMove,
          diagnose:message => notify("diagnostic",{message}),
          onFailure:message => notify("draft-error",{message})});
      } else if (!readOnly && service && !folder.draftScope) {
        let warned = false;
        api.on(event => { if (event === "dirty" && api.dirty && !warned) { warned=true; notify("diagnostic",{message:"This host cannot keep private drafts of this folder. Save to preserve your changes."}); } });
      }
      return api;
    } catch (e) { await close(); throw e; }
  }
  return Object.freeze({open, workerIO, conversionWorker, projectSettings, update, listOf, arrange});
})();
