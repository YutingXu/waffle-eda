"use strict";
// WaffleCommit: the one path for a change to a design, the same for the editor, scripts, extensions, MCP tools,
// proposals and merges. In order:
//   1. may this change be made (the revision is released, a document is closed or held by someone else);
//   2. the design is marked, and the change is made;
//   3. a locked object it changed refuses it (Waffle.locks);
//   4. what follows from it is brought along: each follower settles;
//   5. the revision, and a release it made, are checked again;
//   6. the host records it.
// A change refused on the way, and one that throws, is put back whole: nothing of it is recorded or counted.
//
//   WaffleCommit.run(host, change, options) -> {refused} or the result
//   WaffleCommit.begin(host, {documents, doc, items, scoped, gesture}) -> {refused} or a work
//   WaffleCommit.finish(work, {change, touched, designators, record}) -> {refused} or the result
//   WaffleCommit.abandon(work)
// begin and finish are for a change made in between (a drag, an operation of an MCP tool); run takes the options of both.
//   documents, doc           the ids of the documents edited, and the one that objects named alone are in
//   scoped, items            a change that said beforehand what it writes (a proposal), and the ids it named
//   gesture                  made on the canvas as it goes: it may still be given up, and is asked about once it is done
//   touched                  what the change declares (hintOf); designators: parts whose designators are placed again
//   record(result, work)     keeps the change; false when it did not stand
// A result is {touched, followed: Map follower -> what it says it did, notes: [text], released}; refused is {code, reason,
// items, needs}, with code "revision", "closed", "locked", "held", "code" (what follows is not loaded) or "host" (record).
// What is said and drawn is the caller's.
//
// host, the keeper of a design:
//   project()                the design
//   mark() -> state          the design as it is; putBack(state, "reject" | "rollback") puts it back (reject: refused)
//   lockedChanges(state, touched) -> [{before, after}], the locked objects that differ from the mark
//   released(state)          why a released design refuses it, once it is made (blocked, below, when left out)
//   closed(work), held(ids)  why documents take no edit; why these objects are someone else's
//   journal(), defs(), report(error), documents(state, touched) -> the documents it changed, when no hint says
globalThis.WaffleCommit = (() => {
  const R = () => globalThis.WaffleRevisionRecord, L = () => globalThis.Waffle.locks;

  // ------------------------------------------------------------------ what follows a change
  // A follower is registered by the package that owns the content, before its code is loaded:
  //   id, title                what it is called, for a person ("Teardrops")
  //   needs: [global]          the code it settles with; before, settle and arrived get it after their arguments
  //   reads(project, docs)     whether these documents hold its content. Content whose code is not here refuses a change.
  //   stage                    its place in the order: a typed value, an object, a copy of objects, the library
  //   before(work)             ahead of the change; work.gesture: write nothing, the change may still be given up
  //   settle(work)             -> {did, note, moved: a copy changed, held: [ids of what it made again], touched: hints, unknown}
  //   arrived(project, touched) -> hints of what moved with a change that was settled where it was made
  const STAGES = ["value", "object", "copy", "library"], followers = [];
  function follower(f) {
    if (!STAGES.includes(f.stage)) throw Error("Unknown follower stage " + f.stage + ".");
    const at = followers.findIndex(x => x.id === f.id);
    if (at >= 0) followers.splice(at, 1);
    followers.push(f);
    followers.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
  }
  const lacks = f => (f.needs || []).filter(name => !globalThis[name]);
  const code = f => (f.needs || []).map(name => globalThis[name]);
  const reads = (f, project, docs) => !!f.reads?.(project, docs);
  /** The code that follows a change of this design, by global name: a host loads it with the design. */
  const needs = project => [...new Set(followers.filter(f => reads(f, project, project.documents)).flatMap(f => f.needs || []))];
  /** Whether anything in these documents can follow a change of them. */
  const follows = (project, docs = project.documents) => followers.some(f => reads(f, project, docs));
  /** Why these documents take no edit yet: what follows it is not loaded (needs: the code to load). Null when all is here. */
  function unready(project, docs = project.documents) {
    const gone = followers.filter(f => lacks(f).length && reads(f, project, docs));
    return gone.length ? {code: "code", needs: [...new Set(gone.flatMap(lacks))],
      reason: gone.map(f => f.title).join(" and ") + " cannot follow this edit until their code has loaded. Nothing was changed. Try again."} : null;
  }

  // ------------------------------------------------------------------ hints
  // What an edit declares, as the undo journal takes it. t: objects of d, a list of hints, or a function that gives either.
  // An empty list says only that no item's content changed.
  function hintOf(t, d) {
    if (typeof t === "function") t = t();
    if (!t) return;
    return [t].flat().some(h => h && !h.kind && (h.doc?.items || h.library === true || Array.isArray(h.library) || h.fields)) ? t : {doc: d, items: t};
  }
  // The documents a change settles: the ones it is made in, and the ones whose objects it names one by one. (A hint that
  // names a whole document says that it was put there, settled where it was made.)
  function documentsOf(work) {
    const {project, host, state, touched} = work, find = id => project.documents.find(d => d.id === id);
    const docs = new Set((work.documents || []).map(find).filter(Boolean));
    for (const h of [touched].flat()) {
      const d = typeof h?.doc === "string" ? find(h.doc) : h?.doc;
      if (d && h.items?.length && h.items !== d.items && project.documents.includes(d)) docs.add(d);
    }
    if (!touched) for (const d of host.documents?.(state) || []) docs.add(d);
    return [...docs];
  }

  // ------------------------------------------------------------------ the change
  const blocked = project => R().blocked(project) ? R().message(project) : "";
  function refusal(work) {
    const revision = work.host.released ? "" : blocked(work.project);
    if (revision) return {code: "revision", reason: revision};
    const closed = work.host.closed?.(work);
    return closed ? {code: "closed", reason: closed} : null;
  }
  function begin(host, {documents, doc, items, scoped = false, gesture = false} = {}) {
    const work = {host, project: host.project(), documents, doc, items, scoped, gesture};
    // (A gesture is asked once it is done: until then it changes nothing for good.)
    const near = documents && work.project.documents.filter(d => documents.includes(d.id));
    const no = !gesture && refusal(work) || unready(work.project, near || work.project.documents);
    if (no) return {refused: no};
    const before = () => { for (const f of followers) if (f.before && !lacks(f).length) f.before(work, ...code(f)); };
    if (gesture) before();
    work.state = host.mark();
    work.project = host.project();
    work.journal = host.journal?.();
    work.frozen = R().releasedIds(work.project.revisions);
    work.draft = R().draftState(work.project);
    work.locked = R().locked(work.project);
    if (!gesture) try { before(); } catch (error) { host.putBack(work.state, "rollback", error); throw error; }
    return work;
  }

  function finish(work, {change, touched, designators, record} = {}) {
    const {host, state} = work, notes = [], followed = new Map(), more = [];
    const asked = new Map(); // the locked objects the change itself reached
    let refused = null, copied = false, unknown = false;
    const stop = no => { refused = no; throw refused; };
    const settle = () => {
      if (work.gesture) { const no = refusal(work); if (no) stop(no); }
      change?.();
      const project = work.project = host.project();
      if (typeof touched === "function") touched = touched();
      work.touched = hintOf(touched, work.doc);
      // Before anything settles: what settling does to a locked object follows from the edit.
      const locked = host.lockedChanges(state, work.touched), broken = L().refused(locked);
      for (const c of locked) asked.set(c.before.id, JSON.stringify(c.after));
      if (broken.length) stop({code: "locked", items: broken, reason: L().message(broken)});
      work.docs = documentsOf(work);
      work.designators = designators;
      // A draft opened or started can hold boards another program left behind.
      work.reopened = !R().sameState(work.draft, R().draftState(project));
      work.defs = () => host.defs?.() ?? new Map(project.library.map(d => [d.id, d]));
      work.report = error => host.report?.(error);
      const wide = !work.touched || [work.touched].flat().some(h => h?.library), no = unready(project, wide ? project.documents : work.docs);
      if (no) stop(no);
      for (const f of followers) {
        if (!f.settle || lacks(f).length) continue;
        const r = f.settle(work, ...code(f));
        if (!r) continue;
        followed.set(f.id, r.did);
        if (r.note) notes.push(r.note);
        if (r.moved) copied = true;
        if (r.unknown) unknown = true;
        if (r.touched?.length) more.push(...r.touched);
        const held = work.scoped && r.held?.length && host.held?.(r.held);
        if (held) stop({code: "held", reason: held});
      }
      const closed = host.released ? host.released(state) : blocked(project);
      if (closed) stop({code: "revision", reason: closed});
      if (work.scoped && !work.locked && R().locked(project)) {
        const store = globalThis.WaffleRevisionStore;
        if (!store) throw Error("Load revision history before releasing a design.");
        store.checkWorkingRelease(project);
      }
    };
    try { if (work.journal?.duringEdit) work.journal.duringEdit(settle); else settle(); }
    catch (error) {
      const lock = !refused && R().refused(error);
      host.putBack(state, refused || lock ? "reject" : "rollback", refused || lock ? undefined : error);
      if (refused) return {refused};
      if (lock) return {refused: {code: "revision", reason: error.message}};
      throw error;
    }
    // What settling changed it declares itself (WaffleUndoStore.wrote); a settling that failed cannot say.
    const named = unknown ? undefined : work.touched;
    const result = {touched: named && more.length ? [named, more].flat() : named, followed, notes,
      released: R().newReleases(work.frozen, work.project.revisions)};
    if (copied) L().settled(host.lockedChanges(state, result.touched).filter(c => asked.get(c.before.id) !== JSON.stringify(c.after)));
    return record?.(result, work) === false ? {refused: {code: "host", reason: ""}} : result;
  }
  function run(host, change, o = {}) {
    const work = begin(host, o);
    return work.refused ? work : finish(work, {...o, change});
  }
  const abandon = work => work.host.putBack(work.state, "rollback");

  /** For a design that changed as a whole and was settled where that was done (a script's result): locks and the
   *  revision alone. Returns the refusal, or null. */
  function judge(host, state) {
    const broken = L().refused(host.lockedChanges(state)), closed = !broken.length && host.released(state);
    return broken.length ? {code: "locked", items: broken, reason: L().message(broken)} : closed ? {code: "revision", reason: closed} : null;
  }

  /** What moves with a change that was settled where it was made (a collaborator's edit, a number worked out later, a
   *  project shown). It is part of that change, and no edit of this person. Returns the hints of what moved. */
  const arrived = (project, touched) => followers.flatMap(f => f.arrived && !lacks(f).length ? f.arrived(project, touched, ...code(f)) : []);

  // ------------------------------------------------------------------ keepers without a journal
  /** A copy of plain data, as saving and reading it gives. (Many times faster than by way of its text.) kept: gets each
   *  object followed by its copy. */
  function copyOf(v, kept) {
    if (v === null || typeof v !== "object") return v;
    const out = Array.isArray(v) ? [] : {};
    kept?.push(v, out);
    if (Array.isArray(v)) for (const x of v) out.push(x === undefined ? null : copyOf(x, kept));
    else for (const k of Object.keys(v)) if (v[k] !== undefined) out[k] = copyOf(v[k], kept);
    return out;
  }
  /** The keeper of a design that is changed where it stands, on a host with no journal. Work bound to an object of the
   *  design stays bound when a change is taken back: each object gets back what it held. differ(was, now): the documents
   *  that differ between two states (WaffleProposal.changedDocuments). */
  const inPlace = (project, differ) => ({
    project: () => project,
    mark() { const kept = []; return {was: copyOf(project, kept), kept}; },
    putBack({kept}) {
      const own = new Map();
      for (let k = 0; k < kept.length; k += 2) own.set(kept[k + 1], kept[k]);
      for (const [copy, o] of own) {
        if (Array.isArray(o)) o.length = 0; else for (const key of Object.keys(o)) delete o[key];
        for (const key of Object.keys(copy)) o[key] = own.get(copy[key]) ?? copy[key];
      }
    },
    lockedChanges: ({was}) => L().changes(L().held(was), project),
    documents: ({was}) => differ(was, project)
  });

  // ------------------------------------------------------------------ the board
  // Its settle belongs to the kernel (board-edit.js); what it settles with is declared by the packages that own it.
  const boards = docs => docs.filter(d => d.kind === "pcb");
  follower({id: "board", title: "The board's objects", stage: "object", needs: ["WaffleBoardEdit"],
    reads: (project, docs) => boards(docs).some(d => d.lengthTuning?.meanders?.length || d.items?.some(i => i.kind === "polygon")) || boards(docs).length > 0 && project.library.some(d => d?.mirrorOf),
    settle(work, B) {
      const {project, touched, designators, report} = work, did = [];
      let unknown = false;
      for (const doc of work.docs) {
        // A board that cannot be settled keeps the edit; the checks report what was left behind.
        try { did.push({doc, ...B.settle(doc, project, work.defs(), {touched: touched && [touched].flat(), designators, report})}); }
        catch (error) { report(error); unknown = true; globalThis.Waffle.pruneOrphanMeanders(doc); }
      }
      return {did, unknown, held: did.flatMap(r => r.teardrops), touched: work.reopened ? B.followDimensions(project) : []};
    },
    arrived: (project, touched, B) => B.followDimensions(project, touched)});

  return Object.freeze({follower, needs, follows, hintOf, unready, begin, finish, run, abandon, judge, arrived, copyOf, inPlace});
})();
