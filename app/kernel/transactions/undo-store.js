"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
if (!globalThis.WaffleJournal && typeof require === "function") require("../journal/journal.js");
// WaffleUndoStore: undo for editor.js as per-object deltas. A step costs what it changed, and undo
// or redo patches the live project in place, so caches keyed by object identity (the canvas
// index, connectivity) only see the objects the step touched. What changed is the journal's to find and
// to record (journal.js); this keeps the steps those records make: the states, the branches and their budget.
//
// Undo and redo replay records the store wrote: each puts back the value the shadow holds, so the
// live project equals the shadow afterwards with nothing left to compare. What comes back by identity was out
// of the project and may have changed meanwhile (a copy made with {...old} shares its lists and objects with
// it), so it is set to what the shadow holds, at the cost of what comes back: an element of a list as it is put
// back (play), a container (a document, an object field of one, the project) by seat(). An object whose value is
// right stays the same object. Whatever the editor changes after an undo (it keeps the display units) it
// declares like any other change. With verification on (below), the first sync after an undo or
// redo is a full comparison that must find nothing.
//
// States. history holds the states before each step: {pos} = the log position of that state.
// Undo reverts the log back to a state's position (record by record, in place) and moves those
// records to the redo entry ({recs}); redo re-applies them. Derived changes made without a step
// (live pours) stay in the log, so they belong to the step before them, as snapshots did. An
// edit after undo keeps the replaced redo states as an alternate branch (up to 8). Budget:
// preference history.undoBudgetMB (64), for what the steps and branches hold (the shadow is apart):
// branches go first, then the oldest steps; 500 steps max.
// history-panel.js labels steps from changes(a, b), lists branches() and compares project(state).
// Entries the editor made before this module loaded (whole-project JSON) are lifted once.
//
// Outside changes. What somebody else puts into the project (a sheet read late, a file changed on disk) enters
// through reconcile(), without a step. The steps kept before it still undo and redo what they did and nothing
// else: in a list both changed, elements are found by identity and put back behind the element they stood behind
// (placed), and the steps up to the newest one that changed what the outside change also changed are dropped
// (yieldTo).
globalThis.WaffleUndoStore = (() => {
  const MAX_STEPS = 500, MAX_BRANCHES = 8;
  const G = globalThis, now = () => Date.now();
  // A preference read once the preferences have loaded, then followed by their change event (a read per
  // edit would cost the edit more than the rest of the journal's bookkeeping).
  function followed(key, fallback) {
    let known = false, value, seenVer = -1;
    WaffleKernelHost.when("prefs", P => {
      seenVer = WaffleKernelHost.version("prefs");
      if (typeof P?.on !== "function") { known = false; return; }
      known = true;
      value = WaffleKernelHost.pref(key, fallback);
    }, "undo-pref-" + key);
    WaffleKernelHost.onPref(key, e => {
      if (e?.key === key) { known = true; value = e.value ?? fallback; seenVer = WaffleKernelHost.version("prefs"); }
    }, "undo-pref-on-" + key);
    return () => (known && seenVer === WaffleKernelHost.version("prefs") ? value : WaffleKernelHost.pref(key, fallback));
  }
  const budgetMB = followed("history.undoBudgetMB", 64), verifyHints = followed("history.verifyHints", false);
  const budget = () => Math.max(4, +budgetMB() || 64) * 1048576;
  const strict = () => G.ATRIUM_UNDO_VERIFY ?? G.process?.env?.ATRIUM_UNDO_VERIFY ?? verifyHints();
  const listeners = new Set(), authoredListeners = new Set();
  let sched = null;
  function scheduler(next) {
    const prev = sched;
    if (arguments.length) sched = next && typeof next.idle === "function" && typeof next.cancel === "function" ? next : null;
    return prev;
  }
  const emit = () => { for (const f of listeners) try { f(); } catch (e) { G.console?.error?.(e); } };

  // What one instance holds. S.J is its journal (the owner's side of it, WaffleJournal.create).
  const state = () => ({
    J: null, H: null, F: null, branches: [], seq: 0, disposed: false,
    // liveFrom: the log position the last Undo or Redo left; what comes after it was derived since.
    liveAct: null, action: null, liveFrom: -1, liveState: null, motionSince: null, motionEnd: 0,
    logBytes: 0, logCopper: null, lastDropped: undefined, trimOwed: null, rejecting: 0,
    timer: 0, touchIdle: null, touchSched: null, warm: false, warming: null, warmSched: null, owedHash: null, framed: false, verified: 0, mismatch: 0,
    lifted: new WeakSet(), legacyMade: false
  });

  // ---- what the steps hold ------------------------------------------------------------------------
  // Adds (d = 1) or takes out (d = -1) the runs of a record's coppers in an account {refs, bytes}: each
  // run counted while any record in the account holds it.
  function countCopper(S, a, r, d, redo) {
    for (const c of S.J.coppersOf(r, redo)) S.J.pourSizes(c, (run, n) => {
      const k = (a.refs.get(run) || 0) + d;
      if (k > 0) a.refs.set(run, k); else a.refs.delete(run);
      if (d > 0 && k === 1) a.bytes += n; else if (d < 0 && k === 0) a.bytes -= n;
    });
  }
  // The log's account, kept as records come and go: an edit adds its own records (counted here, on the
  // next read), and records cut from the log's end (undo) or dropped from its start (trim) are taken out
  // where they leave. It is counted afresh only for a new log or one extended at its start (lift).
  //   to: the absolute position up to which the log's records are counted
  function logHeld(S) {
    const {J} = S, a = S.logCopper ??= {to: J.start(), refs: new Map(), bytes: 0}, end = J.end();
    for (let i = Math.max(J.start(), a.to); i < end; i++) countCopper(S, a, J.recordAt(i), 1);
    a.to = end;
    return a;
  }
  // Records leaving the log from absolute position `from` on (its end when cut, its start when dropped):
  // out of its account if they were counted.
  function logReleases(S, from, recs, cut) {
    const a = S.logCopper;
    if (!a) return;
    for (let i = 0; i < recs.length && from + i < a.to; i++) countCopper(S, a, recs[i], -1);
    if (cut) a.to = Math.min(a.to, from);
  }
  // The copper the retained records hold: {bytes, drop(recs)}, bytes the size of the distinct runs of
  // every record of the log, the Redo states and the alternate branches; drop(recs) takes records of the
  // Redo states or branches that are no longer retained out (the log's own leave through logReleases).
  // The log's part is kept (logHeld); the Redo states and branches, usually none, are counted here.
  function coppersIn(S, recs) { const l = []; for (const r of recs) for (const c of S.J.coppersOf(r, true)) l.push(c); return l; }
  function copperHeld(S) {
    const {J} = S, kept = logHeld(S), more = new Map();   // run -> [count, size] for the Redo states and branches
    const each = (recs, d) => {
      for (const r of recs || []) for (const c of J.coppersOf(r, true)) J.pourSizes(c, (run, n) => {
        const e = more.get(run), k = (e ? e[0] : 0) + d;
        if (k > 0) more.set(run, [k, n]); else more.delete(run);
      });
    };
    // (The records of a Redo state or a branch are listed once, and again where jump() or cutTo() adds to them.)
    const count = list => { for (const c of list) J.pourSizes(c, (run, n) => { const e = more.get(run); more.set(run, [(e ? e[0] : 0) + 1, n]); }); };
    if (S.F) for (const f of S.F) if (f.recs) count(f.coppers ??= coppersIn(S, f.recs));
    for (const br of S.branches) count(br.coppers ??= coppersIn(S, branchRecs(br)));
    // A run held both by the log and by a Redo state or branch counts once.
    const bytes = () => {
      let b = kept.bytes;
      for (const [run, e] of more) if (!kept.refs.has(run)) b += e[1];
      return b;
    };
    return {get bytes() { return bytes(); }, drop: recs => each(recs, -1)};
  }
  // The same bytes counted from every retained record, with nothing kept (a test compares the two).
  function copperCounted(S) {
    const a = {refs: new Map(), bytes: 0};
    for (const r of S.J.records()) countCopper(S, a, r, 1);
    for (const r of [...(S.F || []).flatMap(f => f.recs || []), ...S.branches.flatMap(branchRecs)]) countCopper(S, a, r, 1, true);
    return a.bytes;
  }
  const branchRecs = br => [...(br.ancestry || []), ...br.trees.flatMap(t => t.recs || [])];
  const recsBytes = (S, recs) => recs.reduce((a, r) => a + S.J.weigh(r), 0);
  // The records' own bytes (copper apart): the steps, the Redo states and the branches. The shadow is no part of the
  // budget: dropping steps cannot free it, so a project larger than the budget would keep one step (#817).
  function recordBytes(S) {
    let b = S.logBytes;
    if (S.F) for (const f of S.F) if (f.recs) b += f.bytes ??= recsBytes(S, f.recs);
    for (const br of S.branches) b += br.bytes;
    return b;
  }
  const historyBytes = S => recordBytes(S) + copperHeld(S).bytes;

  // ---- turns: recording when idle, and hashes ahead of the marks -------------------------------------
  // A change waits to be recorded (the journal's touch): when idle (via the injected idle scheduler, or
  // setTimeout when none is registered), at most 400 ms later.
  function clearTouchIdle(S) {
    if (S.touchIdle == null) return;
    const id = S.touchIdle, s = S.touchSched;
    S.touchIdle = null; S.touchSched = null;
    s?.cancel(id);
  }
  function recordSoon(S) {
    if (S.timer || typeof setTimeout !== "function") return;
    let ran = false;
    const finish = fromIdle => {
      ran = true;
      G.clearTimeout?.(S.timer); S.timer = 0;
      if (fromIdle) { S.touchIdle = null; S.touchSched = null; }
      else clearTouchIdle(S);
      S.J.syncWaiting();
    };
    const I = sched;
    if (!I) { S.timer = setTimeout(() => finish(false), 30); return; }
    const handle = I.idle(() => finish(true), {timeout: 400});
    if (ran) return;
    if (handle != null) { S.touchIdle = handle; S.touchSched = I; }
    S.timer = setTimeout(() => finish(false), 400);
  }
  // Warm-up: the locked objects and every element's hash, in idle slices; marks store root hashes from then on.
  function prime(S, deadline) { const done = S.J.prime(deadline); if (done) S.warm = true; return done; }
  function warmLater(S) {
    S.warm = false;
    if (S.warming != null || typeof setTimeout !== "function") return;
    // Only while there is a shadow left to hash (a reset or an unloaded project stops it).
    // A callback that timed out (no idle period came) hashes for 4 ms instead of the deadline's none.
    let ran = false;
    const I = sched, step = d => {
      ran = true;
      S.warming = null; S.warmSched = null;
      if (d?.didTimeout) { const clock = () => G.performance?.now?.() ?? Date.now(), end = clock() + 4; d = {timeRemaining: () => end - clock()}; }
      if (S.J.node() && !S.warm && !prime(S, d)) warmLater(S);
    };
    const handle = I ? I.idle(step, {timeout: 4000}) : setTimeout(() => step({timeRemaining: () => 8}), 50);
    if (!ran && handle != null) { S.warming = handle; S.warmSched = I; }
  }
  function cancelTimers(S) {
    G.clearTimeout?.(S.timer); S.timer = 0;
    clearTouchIdle(S);
    if (S.warming != null) {
      const id = S.warming, s = S.warmSched;
      S.warming = null; S.warmSched = null;
      if (s) s.cancel(id);
      else G.clearTimeout?.(id);
    }
  }
  const markHash = S => S.warm ? S.J.rootHash() : null;
  // The restored project's hash against the state's. For an editor that asks for marks in its frames
  // (prepareMark) it is compared in the frame after the undo or redo, provided nothing changed the shadow
  // since, as reading the hash costs the restore more than the rest of its bookkeeping; with verification
  // on, and for any other caller, at once.
  function checkHash(S, state) {
    const {J} = S;
    if (!S.warm || state?.hash == null || !J.node() || state.diskEpoch !== J.diskEpoch()) return;
    if (S.framed && !strict()) { S.owedHash = {state, root: J.node(), gen: J.shadowGen()}; return; }
    compareHash(S, state);
  }
  function settleHash(S) {
    const o = S.owedHash, {J} = S;
    S.owedHash = null;
    if (o && o.root === J.node() && o.gen === J.shadowGen() && S.warm && o.state.diskEpoch === J.diskEpoch()) compareHash(S, o.state);
  }
  function compareHash(S, state) {
    S.verified++;
    const h = S.J.rootHash();
    if (h === state.hash) return;
    S.mismatch++;
    const msg = "undo: the restored project differs from the saved state (hash " + h + " ≠ " + state.hash + ")";
    if (strict() === "throw") throw Error(msg);
    G.console?.error?.(msg);
  }

  // ---- records there and back ----------------------------------------------------------------------
  function authored(S, out, dir, restored = false) {
    if (S.rejecting || !out.length || !authoredListeners.size) return;
    for (const fn of authoredListeners) try { fn(out, dir, S.J.node()?.ref, S.liveAct?.action, restored); }
    catch (error) { G.console?.error?.(error); }
  }
  function replay(S, recs, dir, held) { S.J.run(recs, dir, held); authored(S, recs, dir, true); }
  // Cut the log back to an absolute position, reverting what follows; returns the records cut.
  function cutTo(S, pos) {
    const from = Math.max(S.J.start(), pos), recs = S.J.cut(from);
    logReleases(S, from, recs, true);
    // A journal position can be reused after Undo. Move any branch whose shared
    // history was cut onto the remaining prefix, saving its removed ancestry.
    for (const branch of S.branches) if (branch.anchor > pos) {
      const ancestry = recs.slice(0, branch.anchor - pos);
      branch.ancestry = ancestry.concat(branch.ancestry); branch.coppers = undefined;
      branch.bytes += recsBytes(S, ancestry);
      branch.anchor = pos;
      branch.fork.pos = undefined;
    }
    replay(S, recs, -1);
    S.logBytes -= recsBytes(S, recs);
    return recs;
  }
  function append(S, recs, held) { replay(S, recs, 1, held); S.logBytes += recsBytes(S, recs); S.J.extend(recs); }

  // A disk or hydration update becomes part of the shadow without adding an undo step.
  // Keep the existing owner nodes so journal records for other documents still replay.
  // fields: project fields fn may write, by name, or true for all but the documents and the library.
  // held: the mark of a drag that goes on over a change to nothing it holds (a sheet read late). What the drag has moved
  // so far is neither compared nor recorded: it is the step made of that mark, or is put back.
  // Returns how many Undo and Redo steps the change cost (yieldTo).
  /**
   * @param {any} S
   * @param {Project} project
   * @param {() => void} fn
   * @param {{doc?: WaffleDocument, library?: boolean | Array<object | string>, structureChanged?: boolean, fields?: true | string[], held?: any}} [options]
   */
  function reconcile(S, project, fn, options) {
    const out = S.J.reconcile(project, fn, options, !S.H && !S.F);
    if (!out) return 0;
    const lost = yieldTo(S, out);
    keepMark(S, options?.held);
    return lost;
  }
  // A drag's mark outlasts the records before it: where they went, its step starts at the first one left.
  function keepMark(S, held) { if (held && held.pos < S.J.start()) { held.pos = S.J.start(); held.hash = null; } }
  const inLibrary = r => !r.node?.doc && r.node?.path === "library", ofLibrary = r => r.t === "s" && inLibrary(r);
  // What a record changed, as paths from the project: a field, or elements of a list by id (the list, when one has none).
  function touches(S, r) {
    if (r.t === "r") return [""];
    const at = (r.node.doc ? "/documents/" + r.node.doc.ref.id : "") + (r.node.path && "/" + r.node.path.replaceAll(".", "/"));
    if (r.t === "k") return r.before === r.after ? [] : [at + "/" + r.key];
    const all = S.J.elements(r);
    return all.every(e => e?.id != null) ? all.map(e => at + "/" + e.id) : [at];
  }
  // Undo and Redo stop at the newest step that changed what an outside change (out) also changed: the step would bring
  // back a value, or take away an object, that is no longer its own. A definition the outside change brings or uses
  // (held) belongs to the project from now on: the steps that added or removed it leave it, at no cost, and the ones that
  // edited it still undo and redo the edit. Where a step knew another object under that id, Undo stops too.
  // Returns how many steps are dropped.
  function yieldTo(S, out) {
    const {J, H, F, branches} = S, log = J.records(), base = J.start();
    const hit = new Set(), over = new Set(), held = new Set(), came = new Set(), up = p => p.slice(0, p.lastIndexOf("/"));
    for (const r of out) {
      for (const path of touches(S, r)) { hit.add(path); for (let p = path; p;) over.add(p = up(p)); }
      for (const e of r.t === "s" ? r.inserted.map(op => op[1]) : J.elements(r)) {
        if (ofLibrary(r)) { held.add(e?.id); came.add(e?.id); }
        for (const item of e?.items || [e]) if (item?.kind === "part") held.add(item.def);
      }
    }
    for (const r of out) if (ofLibrary(r)) for (const op of r.removed) { held.delete(op[1]?.id); came.delete(op[1]?.id); }
    const other = new Set();   // the records that knew another object under a held id
    if (held.size) {
      // What stands under the held ids before a record of the library and after it.
      const sides = r => (r.t === "e" ? [[r.ref], [r.ref]] : [r.removed, r.inserted].map(ops => ops.map(op => op[1])))
        .map(list => new Map(list.filter(e => held.has(e?.id)).map(e => [e.id, e])));
      // defs: the object each held id stands for, followed from now one record at a time (null: none was there, the change
      // brought one).
      const follow = (defs, r, dir) => {
        if (!inLibrary(r)) return defs;
        const [from, to] = dir > 0 ? sides(r) : sides(r).reverse(), next = new Map(defs);
        for (const id of [...from.keys(), ...to.keys()]) if (defs.has(id)) {
          if (defs.get(id) && defs.get(id) !== (from.get(id) || to.get(id))) other.add(r);
          next.set(id, to.get(id) || from.get(id));
        }
        return next;
      };
      const along = (defs, recs) => recs.reduce((d, r) => follow(d, r, 1), defs), redo = (F || []).slice().reverse().flatMap(s => s.recs || []);
      let defs = new Map(J.libraryRefs().filter(e => held.has(e?.id)).map(e => [e.id, came.has(e.id) ? null : e]));
      along(defs, redo);
      for (let i = log.length; i >= 0; i--) {
        for (const br of branches) if (br.anchor === base + i) along(defs, branchRecs(br));
        if (i) defs = follow(defs, log[i - 1], -1);
      }
      for (const r of [log, redo, ...branches.map(branchRecs)].flat()) if (ofLibrary(r)) {
        const [was, is] = sides(r), own = op => !held.has(op[1]?.id) || was.has(op[1].id) && is.has(op[1].id);
        if (was.size || is.size) { r.removed = r.removed.filter(own); r.inserted = r.inserted.filter(own); J.markLibraryShared(); }
      }
    }
    const taken = path => { if (hit.has("") || over.has(path)) return true; for (let p = path; p; p = up(p)) if (hit.has(p)) return true; return false; };
    const clash = r => hit.has("") || other.has(r) || touches(S, r).some(taken);
    const at = log.findLastIndex(clash) + 1, drop = (list, n) => list?.splice(0, n).length || 0;
    let lost = 0;
    if (at) {
      lost = drop(H, H?.filter(s => s.pos < base + at).length);
      dropBefore(S, H?.length ? H[0].pos : base + at);
    }
    // (A redo state further on is reached through the nearer ones, which come last.)
    lost += drop(F, F && F.findLastIndex(s => s.recs?.some(clash)) + 1);
    for (let i = branches.length - 1; i >= 0; i--) if (branchRecs(branches[i]).some(clash)) branches.splice(i, 1);
    if (lost) { S.liveState = null; emit(); }
    return lost;
  }

  // ---- states ------------------------------------------------------------------------------------
  // A state before an edit (editor snapshot()). Cheap unless a change is still unrecorded.
  function mark(S, project, meta = {}) {
    const {J} = S;
    J.syncTold(project); J.opened();
    if (!J.node()) { S.legacyMade = true; return {project: JSON.stringify(project), ...meta}; }
    return {id: ++S.seq, pos: J.end(), current: meta.current, selected: meta.selected, ids: meta.ids, fileSession: meta.fileSession, imports: meta.imports, projectEpoch: meta.projectEpoch, draft: meta.draft, act: S.liveAct, time: now(), diskEpoch: J.diskEpoch(), libraryEpoch: J.libraryVersion(), hash: markHash(S)};
  }
  // The mark taken for a restore or an outside change (here) moves on to what the comparison before it recorded.
  function compareAll(S, here) {
    const {J} = S;
    if (J.compareAll() && here) { here.pos = J.end(); here.hash = markHash(S); here.libraryEpoch = J.libraryVersion(); }
  }
  // For an editor that asks for marks in its frames (prepareMark), an edit's step is brought within the budget in
  // the frame after it, or before the next step or restore when that comes first: until then the history holds one
  // step or a few records more than the budget allows. With verification on, and for any other caller, at once.
  function trimLater(S, history) {
    if (S.framed && !strict()) S.trimOwed = history; else trim(S, history);
  }
  function trimNow(S) {
    const h = S.trimOwed;
    S.trimOwed = null;
    if (h && h === S.H) trim(S, h);
  }
  function trim(S, history) {
    const {J, branches} = S;
    while (history.length > MAX_STEPS) history.shift();
    const max = budget(), copper = copperHeld(S), over = () => recordBytes(S) + copper.bytes > max;
    while (over() && branches.length) copper.drop(branchRecs(branches.shift()));
    while (over() && history.length > 1) { history.shift(); dropBefore(S, history[0].pos, copper); }
    // (At the oldest state, what was derived since the undo that led there: Redo takes it back first.)
    dropBefore(S, history.length ? history[0].pos : S.F?.length && S.liveFrom >= J.start() ? S.liveFrom : J.end(), copper);
  }
  // copper (optional): a copperHeld() account the dropped branches leave (the log's own records leave
  // its account here).
  function dropBefore(S, pos, copper) {
    const {J, branches} = S, from = J.start();
    if (!(pos > from)) return;
    const gone = J.records(from, pos);
    if (gone.length) S.lastDropped = gone.at(-1);
    S.logBytes -= recsBytes(S, gone);
    logReleases(S, from, gone);
    J.dropFirst(gone.length);
    for (let i = branches.length - 1; i >= 0; i--) if (branches[i].anchor < J.start()) { const [br] = branches.splice(i, 1); copper?.drop(branchRecs(br)); }
  }
  // A point the history does not cross (a release, revision-store.js): every step before it, the redo states and the
  // alternate branches are forgotten; the current state is where undo stops. What no hint named is found first: found
  // later, it would join a step made after the point and be taken back with it.
  // read (optional): a hint for what was read from disk into the project before this. It is no edit, so it alone does
  // not ask for the comparison. held: as in reconcile().
  function seal(S, history, future, read, held) {
    const {J, branches} = S;
    if (read) J.addScope(read);
    if (held) J.sync(undefined, held); else compareAll(S);
    history.length = 0; future.length = 0;
    const copper = copperHeld(S);
    while (branches.length) copper.drop(branchRecs(branches.shift()));
    dropBefore(S, J.end(), copper); keepMark(S, held);
    emit();
  }
  // Redo states an edit is about to discard become an alternate branch (oldest first, tip last).
  function fork(S, future, keep) {
    if (!future.length) return;
    const trees = future.slice().reverse();
    future.length = 0;
    if (!keep || S.liveFrom < S.J.start() || trees.some(t => !t.recs)) return;
    retainBranch(S, {pos: S.liveFrom, time: now(), act: null}, trees);
  }
  function retainBranch(S, fork, trees) {
    S.branches.push({
      id: "b" + ++S.seq, time: now(), fork: {...fork, id: ++S.seq, fork: true},
      anchor: fork.pos, ancestry: [], trees,
      bytes: trees.reduce((sum, t) => sum + (t.bytes ??= recsBytes(S, t.recs)), 0)
    });
    while (S.branches.length > MAX_BRANCHES) S.branches.shift();
  }
  // An edit: `state` is the mark taken before it; label names it (else the action that ran).
  function checkpoint(S, history, future, state, label) {
    if (history.length) trimNow(S);   // (Without a step before it, the trim would take what unchanged() recorded of this one.)
    S.H = history; S.F = future;
    history.push(state);
    lift(S, history, future);
    fork(S, future, true);
    S.liveAct = {label: label || "", action: S.action && now() - S.action.at < 120000 ? S.action.id : "", time: now(), id: ++S.seq};
    S.liveFrom = -1;
    trimLater(S, history); emit();
  }
  // n < 0 undoes, n > 0 redoes |n| steps from the live state `here` (a mark); the live project is
  // patched at once; returns the state restored (its current, selected and ids).
  function jump(S, history, future, here, n) {
    const {J} = S;
    trimNow(S);
    S.H = history; S.F = future;
    lift(S, history, future); compareAll(S, here);
    S.motionSince = J.position();
    if (n < 0) {
      const k = Math.min(-n || 1, history.length);
      if (!k) return null;
      const target = history[history.length - k];
      // Changes derived since the last undo stay with the state undone from. The redo state above it was reached
      // without them: its records take them back first.
      const above = future.at(-1);
      if (above && S.liveFrom >= J.start() && S.liveFrom < J.end()) {
        above.recs = J.records(S.liveFrom).reverse().map(J.invert).concat(above.recs); above.bytes = above.coppers = undefined;
      }
      let top = J.end();
      here.pos = undefined;
      const moved = [here, ...history.splice(history.length - k + 1).reverse()];
      history.pop();
      // Each state above the target gets the records that lead to it from the state below it.
      const recs = cutTo(S, target.pos);
      S.motionEnd = J.position();
      for (const s of moved) {
        const from = s === here ? (moved[1]?.pos ?? target.pos) : nextBelow(moved, s, target);
        s.recs = recs.slice(from - target.pos, top - target.pos); s.bytes = s.coppers = undefined;
        top = from; future.push(s); s.pos = undefined;
      }
      S.liveFrom = J.end(); S.liveAct = target.act; target.pos = undefined;
      checkHash(S, target); done(S, history); return target;
    }
    const k = Math.min(n, future.length);
    if (!k) return null;
    // Changes made since the undo (derived) go: the state redone from is the one without them.
    if (S.liveFrom >= J.start() && S.liveFrom < J.end()) { cutTo(S, S.liveFrom); here.hash = markHash(S); }
    here.pos = J.end(); history.push(here);
    // All k steps are replayed as one run (one object index per list, not one per step: a jump of
    // 500 steps on a 25k-object board took 700 ms that way); each state's position is where its
    // records end.
    let t = null, at = J.end();
    const all = [];
    for (let i = 0; i < k; i++) {
      t = future.pop();
      for (const r of t.recs) all.push(r);
      at += t.recs.length;
      if (i < k - 1) { t.pos = at; history.push(t); }
      t.recs = undefined; t.bytes = t.coppers = undefined;
    }
    append(S, all);
    S.motionEnd = J.position();
    S.liveFrom = J.end(); S.liveAct = t.act;
    checkHash(S, t); done(S, history); return t;
  }
  function nextBelow(moved, s, target) { const i = moved.indexOf(s); return moved[i + 1]?.pos ?? target.pos; }
  function done(S, history) { trimLater(S, history); S.J.restored(); emit(); }
  // Switch to an alternate branch's state as a new step (the current redo states become a branch). The step is
  // made in the live file session, with its imports (here's), as the states jump() returns carry theirs; the project
  // it shows is the tip's (its projectEpoch: the editor's ProjectSession).
  function adopt(S, history, future, here, tip, label) {
    S.H = history; S.F = future;
    if (!S.branches.some(branch => branch.trees.includes(tip))) return null;
    compareAll(S, here);
    const path = pathTo(S, tip);
    if (!path) return null;
    checkpoint(S, history, future, here, label || "Switch to branch");
    S.liveAct.branch = true;
    S.motionSince = S.J.position();
    append(S, path.back.map(S.J.invert).concat(path.forward));
    S.motionEnd = S.J.position();
    done(S, history);
    return {current: tip.current, selected: tip.selected, ids: tip.ids, fileSession: here.fileSession, imports: here.imports, projectEpoch: tip.projectEpoch, draft: tip.draft, act: S.liveAct};
  }
  // Back to a mark, discarding everything since (a failed edit, a cancelled drag, a read-only revert).
  // The live project is compared with the shadow whether or not touch() ran: what is rolled back
  // was changed in place with no change() yet (a failed edit's half, a drag, a mirror while dragging).
  // hint: what changed since the mark, when known (a cancelled drag's objects); else a full sync.
  function rollback(S, state, hint) {
    const {J} = S;
    if (J.node()) J.hinted(hint);
    J.sync();
    S.motionSince = null;
    if (state.project != null) {
      if (!J.node()) return JSON.parse(state.project);
      append(S, [{t: "r", before: J.node(), after: J.capture(JSON.parse(state.project), J.node())}], false);
      return J.node().ref;
    }
    if (state.pos >= J.start() && state.pos <= J.end()) cutTo(S, state.pos);
    return J.node().ref;
  }
  // A refused local transaction was never authored. Roll it back without
  // marking folder members dirty or forwarding a transient edit to observers.
  function reject(S, state) {
    S.rejecting++;
    try {return rollback(S, state);} finally {S.rejecting--;}
  }
  // Redo is dropped (a repour amends the current step).
  function discard(S, future) { future.length = 0; }

  // ---- entries made before this module loaded -----------------------------------------------------
  // [{project: JSON, current, selected, ids}]: the older states become whole-project records.
  // A state from before the store (its project as text) comes only from the editor's lists as the store
  // first sees them, or from a mark taken with no shadow (legacyMade): lists already read whole are not read
  // again for each step.
  // (The lists read whole are held weakly: a closed project's lists go with it.)
  function lift(S, history, future) {
    const {J} = S;
    if (!S.legacyMade && S.lifted.has(history) && S.lifted.has(future)) return;
    if (S.legacyMade) S.lifted = new WeakSet();
    S.legacyMade = false;
    const old = history.filter(s => s.project != null);
    if (!old.length && !future.some(s => s.project != null)) { S.lifted.add(history); S.lifted.add(future); return; }
    J.sync();
    if (!J.node()) return;
    const first = J.records().find(r => r.t === "r")?.before ?? J.node();
    const nodes = old.map(s => J.capture(JSON.parse(s.project), first));
    const recs = nodes.map((nd, i) => ({t: "r", before: nd, after: nodes[i + 1] || first}));
    J.prepend(recs); S.logCopper = null; S.logBytes += recsBytes(S, recs);
    const whole = s => ({current: s.current, selected: s.selected, ids: s.ids, fileSession: s.fileSession, imports: s.imports, projectEpoch: s.projectEpoch, draft: s.draft, act: null, time: now()});
    let k = 0;
    for (let i = 0; i < history.length; i++) if (history[i].project != null) history[i] = {id: ++S.seq, pos: J.start() + k++, ...whole(history[i])};
    // Redo states (nearest last): each one replaces the whole project.
    const fut = future.filter(s => s.project != null);
    if (fut.length) {
      let below = J.node();
      S.liveFrom = J.end();
      for (let i = future.length - 1; i >= 0; i--) {
        const s = future[i];
        if (s.project == null) continue;
        const nd = J.capture(JSON.parse(s.project), below);
        future[i] = {id: ++S.seq, recs: [{t: "r", before: below, after: nd}], ...whole(s)};
        below = nd;
      }
    }
  }

  // ---- reading states (history panel) ---------------------------------------------------------------
  // The live state as a state object (a new one after each change, so cached labels refresh).
  function live(S, rev) {
    if (!S.liveState || S.liveState.rev !== rev || rev === undefined) S.liveState = {id: ++S.seq, live: true, rev, time: S.liveAct?.time || now(), act: S.liveAct};
    return S.liveState;
  }
  function timeline(S, host) {
    const {history, future} = host.undoSteps();
    const current = live(S, host.revision?.());
    const list = [...history, current, ...future.slice().reverse()];
    const alternate = S.branches.slice();
    return {history, future, current, list, at:history.length, branches:alternate,
      has: mark => list.includes(mark) || alternate.some(branch => branch.fork === mark || branch.trees.includes(mark))};
  }
  // The records that produce state b from the state a just before it.
  function recordsOf(S, a, b) {
    const {J} = S;
    if (!b) return [];
    if (b.recs) return b.recs;
    J.sync();
    const from = a?.pos ?? (a?.recs ? J.end() : J.start()), to = b.live ? J.end() : b.pos;
    if (from == null || to == null || from < J.start()) return [];
    return J.records(from, to);
  }
  // Every change from a to b: [{doc, path, added, removed, modified, keys, docAdded, docRemoved}].
  const changes = (S, a, b) => S.J.describe(recordsOf(S, a, b));
  function changeSummary(S, a, b) {
    const records = recordsOf(S, a, b);
    return {rows: S.J.describe(records, true), details: () => S.J.describe(records)};
  }
  // The path to a state is immutable for the duration of a read. A preview never replays
  // records on live objects or calls folder dirty, journal, collaboration or renderer listeners.
  function pathTo(S, s) {
    if (!s || s.live) return {back: [], forward: []};
    const {J, F} = S;
    let pos = s.pos, forward = [];
    if (s.recs || s.fork) {
      const fi = F?.indexOf(s) ?? -1;
      if (fi >= 0) {
        pos = S.liveFrom >= J.start() ? S.liveFrom : J.end();
        for (let i = F.length - 1; i >= fi; i--) forward = forward.concat(F[i].recs);
      } else {
        const branch = S.branches.find(b => b.fork === s || b.trees.includes(s));
        if (!branch) return null;
        pos = branch.anchor;
        forward = branch.ancestry;
        if (s !== branch.fork) {
          for (const t of branch.trees) { forward = forward.concat(t.recs); if (t === s) break; }
        }
      }
    }
    if (!Number.isInteger(pos) || pos < J.start() || pos > J.end()) return null;
    return {back: J.records(pos).reverse(), forward};
  }
  function reviewMark(S, project) {
    return {...mark(S, project), lastRecord: recordBefore(S, S.J.end())};
  }
  function sinceReview(S, s) {
    const {J} = S;
    J.sync();
    if (s.diskEpoch !== J.diskEpoch() || s.pos > J.end() || recordBefore(S, s.pos) !== s.lastRecord) return null;
    return J.records(s.pos);
  }
  // ---- saved moments -----------------------------------------------------------------------------------
  // A moment of the journal a reader comes back to later (the document tabs keep the last clean one, to
  // tell which documents changed since and to put one back as it was). It names the shadow it belongs to
  // (a serial given to the root node), its log position and the record just before that position; it
  // holds no text. While the moment is still on a line the journal holds (the log, the redo states after
  // an undo past it, or an alternate branch), savedPath() is the way from the live state to it: the log's
  // records after it, undone, then the records of the line that leads to it. null once it is not (the
  // steps that reach it were dropped, the project was replaced or reset, the shadow was reconciled).
  const recordBefore = (S, pos) => pos > S.J.start() ? S.J.recordAt(pos - 1) : pos === S.J.start() ? S.lastDropped : null;
  function savedMark(S, project) {
    const {J} = S;
    J.sync(project);
    const serial = J.shadowSerial();
    if (!serial) return null;
    return {serial, pos: J.end(), last: recordBefore(S, J.end()), diskEpoch: J.diskEpoch()};
  }
  function savedPath(S, m) {
    const {J, F} = S;
    J.sync();
    if (!m || !J.node() || J.shadowSerial() !== m.serial || m.diskEpoch !== J.diskEpoch()) return null;
    if (m.pos >= J.start() && m.pos <= J.end() && recordBefore(S, m.pos) === m.last) return {back: J.records(m.pos).reverse(), forward: []};
    if (m.last === undefined) return null;
    // After derived repour inversions or adopt(), m.last may sit at a shifted index on the live log.
    const logRecs = J.records(), logAt = logRecs.lastIndexOf(m.last);
    if (logAt >= 0) return {back: J.records(J.start() + logAt + 1).reverse(), forward: []};
    // Undone past it: the moment is where its record is on the redo states' records (they continue the
    // log from where the undo left it) or on an alternate branch's (they continue it from its anchor).
    const lines = [];
    if (F?.length && S.liveFrom >= J.start()) {
      const recs = [];
      for (let i = F.length - 1; i >= 0 && F[i].recs; i--) for (const r of F[i].recs) recs.push(r);
      lines.push([S.liveFrom, recs]);
    }
    for (const br of S.branches) lines.push([br.anchor, branchRecs(br)]);
    for (const [from, recs] of lines) {
      if (from < J.start() || from > J.end()) continue;
      const j = m.pos - from - 1, at = j >= 0 && j < recs.length && recs[j] === m.last ? j : recs.indexOf(m.last);
      if (at >= 0) return {back: J.records(from).reverse(), forward: recs.slice(0, at + 1)};
    }
    return null;
  }
  // The ids of the documents whose content differs between a saved moment and the live state. null: the journal cannot say.
  function savedChanges(S, m) {
    const path = savedPath(S, m);
    return path && S.J.changedDocuments(path);
  }
  // The project as it was at a saved moment (the journal's reader: unchanged objects are the live ones,
  // except in a document or an object that was replaced since, by a copy too: all of that is read anew),
  // or null when the journal no longer holds the way to it.
  function savedView(S, m) {
    const path = savedPath(S, m);
    return path && S.J.read(path);
  }
  // What outside changes put in since a saved moment, apart from the edits recorded after it: {project: the project
  // without those edits (read as savedView's), cursor: where they start, for itemEdits}. An edit whose step was dropped
  // since (yieldTo) counts as outside. null when none came, or when the moment was undone.
  function outsideSince(S, m) {
    const {J} = S;
    J.sync();
    if (!m || J.shadowSerial() !== m.serial || m.diskEpoch === J.diskEpoch() || m.pos > J.end() || m.pos >= J.start() && recordBefore(S, m.pos) !== m.last) return null;
    const from = Math.max(m.pos, J.start());
    return {project: J.read({back: J.records(from).reverse(), forward: []}).project(), cursor: J.cursorAt(from)};
  }
  function readState(S, s, libraryOnly) {
    S.J.sync();
    const path = pathTo(S, s);
    return path && S.J.read(path, libraryOnly);
  }
  const viewState = (S, s) => readState(S, s, false);
  function libraryAt(S, s) {
    const {J} = S;
    J.sync();
    if (s?.live || s?.libraryEpoch === J.libraryVersion()) return J.node()?.ref.library;
    return readState(S, s, true)?.library();
  }
  function project(S, s) {
    const view = viewState(S, s);
    return view ? JSON.parse(JSON.stringify(view.project())) : null;
  }
  // A user forks the session at an earlier undo mark while the active line is still intact.
  function preserveLine(S, s, history, here) {
    const {J} = S;
    J.sync();
    // A redo becomes a branch in checkpoint(). A previously retained branch shares a mark
    // with the active line, which can itself be preserved when forking from that other tip.
    const alternate = S.branches.find(branch => branch.trees.includes(s));
    const anchor = history.includes(s) ? s : alternate && history.findLast(mark => mark.pos === alternate.anchor);
    const i = history.indexOf(anchor);
    if (!Number.isInteger(anchor?.pos) || i < 0 || anchor.pos < J.start() || anchor.pos >= here.pos) return false;
    const trees = [];
    let pos = anchor.pos;
    for (const next of [...history.slice(i + 1), here]) {
      const stop = next.pos ?? J.end(), recs = J.records(pos, stop);
      trees.push({...next, id: ++S.seq, pos: undefined, recs, bytes: recsBytes(S, recs)}); pos = stop;
    }
    retainBranch(S, anchor, trees);
    trim(S, S.H || history); emit(); return true;
  }
  // The optional Undo highlight reads only the applied journal entries and their live references.
  // A journal gap or large replay can simply skip the effect.
  function motion(S, doc, limit) {
    const since = S.motionSince;
    S.motionSince = null;
    if (!doc || since == null || S.motionEnd - since > limit) return null;
    const touched = new Map();
    for (const [owner, item, before, present] of S.J.entries(since, S.motionEnd) || []) {
      if (owner !== doc) continue;
      const existed = before !== undefined, edited = existed && present;
      const state = touched.get(item);
      if (state) {state.present = present; state.edited ||= edited;}
      else touched.set(item, {existed,present,edited});
    }
    const changed = [], removed = [];
    for (const [item, state] of touched) {
      if (state.present && (!state.existed || state.edited)) changed.push(item);
      else if (!state.present && state.existed) removed.push(item);
    }
    return changed.length || removed.length ? {changed,removed} : null;
  }

  // True when the live project equals the state at mark m (a drag dropped where it started). Without a
  // hint it forces one full sync, so in-place changes no one reported are seen; with one (what the drag
  // moved) only those are compared. A round trip records nothing net.
  function unchanged(S, m, project, hint) {
    if (!m || m.pos == null) return false;
    S.J.hinted(hint); S.J.sync(project);
    const same = ([a, b]) => JSON.stringify(a) === JSON.stringify(b);
    return changes(S, m, {live: true}).every(c => !c.replaced && !c.docAdded && !c.docRemoved && !c.keys?.length
      && !c.added?.length && !c.removed?.length && (c.modified || []).every(same));
  }

  // ---- the life of an instance ----------------------------------------------------------------------
  function pause(S, p) {
    trimNow(S);
    S.J.pause(p);
    cancelTimers(S); S.motionSince = null;
  }
  function activate(S) {
    cancelTimers(S); S.J.activate(); S.trimOwed = null; S.motionSince = null;
    if (S.J.node() && !S.warm) warmLater(S);
    emit();
  }
  function forgetSteps(S) {
    S.owedHash = S.trimOwed = null; S.lifted = new WeakSet(); S.framed = false;
    S.lastDropped = undefined; S.logBytes = 0; S.logCopper = null; S.warm = false;
    cancelTimers(S); S.branches.length = 0; S.liveAct = null; S.liveFrom = -1; S.H = S.F = null;
    S.motionSince = null; S.liveState = null;
  }
  function reset(S, verifiedProject = null) {
    S.verified = S.mismatch = 0;
    forgetSteps(S); S.J.reset(verifiedProject);
    emit();
  }
  function stats(S) {
    const history = historyBytes(S), {J} = S, shadow = J.shadowBytes();
    return {bytes: history + shadow, history, budget: budget(), records: J.end() - J.start(), branches: S.branches.length, shadow, verified: S.verified, mismatch: S.mismatch, warm: S.warm};
  }

  // An instance is one project's steps with the journal they are made of: the two are made, put in front, paused,
  // reset and let go together, and only here.
  function createInstance() {
    const S = state();
    const J = S.J = WaffleJournal.create({
      verify: strict,
      isDerived: k => WaffleCopper.isDerived(k),
      pours: () => G.WafflePCBPours,
      tables: () => G.WaffleTableData,
      wireStretch: item => G.Waffle?.wireStretchState?.(item),
      restoreWireStretch: (item, st) => G.Waffle?.restoreWireStretch?.(item, st),
      waiting: () => recordSoon(S),
      recording() { G.clearTimeout?.(S.timer); S.timer = 0; clearTouchIdle(S); },
      captured(first) { warmLater(S); if (first && S.H) lift(S, S.H, S.F || []); },
      weigh(records) { S.logBytes += recsBytes(S, records); },
      recorded: records => authored(S, records, 1)
    });
    const api = {journal: J.api};
    // Whoever asks finds an edit that was left for later recorded (the journal's recordLater).
    const calls = {mark, checkpoint, jump, adopt, rollback, reject, seal, reconcile, changes, changeSummary, unchanged, live, timeline, project, viewState, libraryAt, reviewMark, sinceReview,
      savedMark, savedChanges, savedView, outsideSince, preserveLine, motion, reset, stats, discard, fork: discard,
      action(S, id) { S.action = id ? {id: String(id), at: now()} : null; },
      current: S => S.liveAct, branches: S => S.branches.slice(),
      // The copper the retained records hold, in bytes. fresh: counted again from every record (a test compares the two).
      copperBytes: (S, fresh) => fresh ? copperCounted(S) : copperHeld(S).bytes,
      prime: S => prime(S, null),
      // The hash the next mark stores, taken now (the frame after an edit), while nothing is unrecorded: the mark
      // then reads it, unless the shadow changed in between.
      prepareMark(S) { S.framed = true; trimNow(S); if (J.node() && S.warm && !J.noted()) { settleHash(S); J.rootHash(); } }};
    // (Five arguments are the most any of these takes; a fixed list passes them without a copy.)
    for (const k of Object.keys(calls)) api[k] = (a, b, c, d, e) => { J.settleLater(); return calls[k](S, a, b, c, d, e); };
    api.pause = p => pause(S, p);
    api.activate = () => activate(S);
    api.isDisposed = () => S.disposed;
    api.dispose = () => {
      if (S.disposed) return;
      S.disposed = true;
      forgetSteps(S); J.dispose();
      if (active === api) front(createInstance());
    };
    return Object.freeze(api);
  }

  let active;
  function front(next) { active = next; WaffleJournal.use(next.journal); }
  front(createInstance());
  // next: the instance to put in front, or none for a new one. verifiedProject: a folder's project as it was read.
  function use(next, verifiedProject = null) {
    if (next?.isDisposed()) next = null;
    const stands = next && next === active;
    if (!stands) {
      active.pause(active.journal.root());
      front(next || createInstance());
    }
    const {journal} = active;
    if (verifiedProject !== null && !journal.root() && !journal.isCleanFolder(verifiedProject)) active.reset(verifiedProject);
    else if (!stands) active.activate();
    return active;
  }
  const facade = {
    create: createInstance,
    use,
    scheduler,
    currentInstance: () => active,
    onAuthored(fn) { authoredListeners.add(fn); return () => authoredListeners.delete(fn); },
    on(f) { listeners.add(f); return () => listeners.delete(f); },
    limits: Object.freeze({MAX_STEPS, MAX_BRANCHES})
  };
  for (const k of Object.keys(active)) {
    if (!(k in facade) && typeof active[k] === "function") facade[k] = (...args) => active[k](...args);
  }
  return Object.freeze(facade);
})();
