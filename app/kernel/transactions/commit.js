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
// begin and finish are for a change made in between (a drag, an operation of an MCP tool); run takes the options of both.
//   documents, doc           the ids of the documents edited, and the one that objects named alone are in
//   scoped, items            a change that said beforehand what it writes (a proposal), and the ids it named
//   gesture                  made on the canvas as it goes: it may still be given up, and is asked about once it is done
//   touched                  what the change declares (hintOf); designators: parts whose designators are placed again
//   record(result, work)     keeps the change; false when it did not stand
// A result is {touched, followed: Map follower -> what it says it did, notes: [text], left: [title], released}; refused is
// {code, reason, items, needs}, with code "revision", "closed", "locked", "held", "code" (what follows is not loaded) or
// "host" (record).
// left: what did not follow because its code cannot be loaded (host.failed). Its documents are remembered, and settle whole
// with the first change that finds the code; until then each is named once.
// What is said and drawn is the caller's.
//
// host, the keeper of a design:
//   project()                the design
//   mark() -> state          the design as it is; putBack(state, "reject" | "rollback") puts it back (reject: refused)
//   lockedChanges(state, touched) -> [{before, after}], the locked objects that differ from the mark
//   released(state)          why a released design refuses it, once it is made (blocked, below, when left out)
//   closed(work), held(ids)  why documents take no edit; why these objects are someone else's
//   changedIds(state, touched) -> [id], every object/document/library id changed since the mark (optional)
//   failed(name)             whether loading this code was tried and failed: an edit does not wait for it
//   journal(), defs(), report(error), documents(state, touched) -> the documents it changed, when no hint says
globalThis.WaffleCommit = (() => {
  const R = () => globalThis.WaffleRevisionRecord, L = () => globalThis.Waffle.locks;
  const collab = () => globalThis.WaffleKernelHost?.collab?.() || null;

  // ------------------------------------------------------------------ project ID diffing
  // Canonical structural diff of object/document/library IDs changed between two project snapshots.
  // Skips derived live pour caches (matching collab-crdt.js) while comparing authored document metadata.
  const DERIVED_PCB_DRAWING = new Set(["pourSignatures", "pourBoardSignatures", "pourSignatureVersion"]);
  function hasStaticArtworkPours(drawing) {
    return !!drawing && typeof drawing === "object" && !Array.isArray(drawing) &&
      drawing.sourceFill !== true && Array.isArray(drawing.pours) &&
      drawing.pours.some(r => r && r.polygon == null);
  }
  function authoredPcbDrawing(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const sourceFill = v.sourceFill === true, dropSourceFill = sourceFill && v.sourceHatchSignature === undefined;
    const rawPours = Array.isArray(v.pours) ? v.pours : null;
    const staticPours = rawPours && !sourceFill ? rawPours.filter(r => r && r.polygon == null) : null;
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] === undefined || DERIVED_PCB_DRAWING.has(k) || (k === "sourceFill" && dropSourceFill)) continue;
      if (k === "pours") { if (staticPours?.length) out.pours = staticPours; continue; }
      out[k] = v[k];
    }
    return Object.keys(out).length ? out : undefined;
  }
  function docMetaJSON(doc) {
    if (!doc || typeof doc !== "object") return "";
    const out = {}, staticPours = hasStaticArtworkPours(doc.pcbDrawing);
    for (const k of Object.keys(doc).sort()) {
      if (k === "items" || doc[k] === undefined) continue;
      if (k === "sourcePourSignature") { if (staticPours) out[k] = doc[k]; continue; }
      if (k === "pcbDrawing" && doc.kind === "pcb") {
        const d = authoredPcbDrawing(doc[k]);
        if (d !== undefined) out[k] = d;
        continue;
      }
      out[k] = doc[k];
    }
    return JSON.stringify(out);
  }
  /** Every item, document, or library id added, removed, or modified between two project snapshots.
   *  When onlyIds is provided, restricts inspection to that id set (fast path for known soft-locks). */
  function diffProjectIds(was, now, onlyIds = null) {
    const want = onlyIds == null ? null : (onlyIds instanceof Set ? onlyIds : new Set(onlyIds));
    if (want && !want.size) return [];
    const changed = new Set();
    const keep = id => typeof id === "string" && id && (!want || want.has(id));
    const diffList = (a = [], b = []) => {
      const before = new Map();
      for (const o of a || []) if (keep(o?.id)) before.set(o.id, o);
      const seen = new Set();
      for (const o of b || []) {
        const id = o?.id;
        if (!keep(id)) continue;
        seen.add(id);
        const prev = before.get(id);
        if (!prev || (prev !== o && JSON.stringify(prev) !== JSON.stringify(o))) changed.add(id);
      }
      for (const id of before.keys()) if (!seen.has(id)) changed.add(id);
    };
    diffList(was?.library, now?.library);
    const oldDocs = new Map((was?.documents || []).filter(d => d?.id).map(d => [d.id, d]));
    const newDocs = new Map((now?.documents || []).filter(d => d?.id).map(d => [d.id, d]));
    for (const [id, d] of oldDocs) {
      const next = newDocs.get(id);
      if (!next) {
        if (keep(id)) changed.add(id);
        for (const it of d.items || []) if (keep(it?.id)) changed.add(it.id);
        continue;
      }
      if (keep(id) && d !== next && docMetaJSON(d) !== docMetaJSON(next)) changed.add(id);
      diffList(d.items, next.items);
    }
    for (const [id, d] of newDocs) {
      if (oldDocs.has(id)) continue;
      if (keep(id)) changed.add(id);
      for (const it of d.items || []) if (keep(it?.id)) changed.add(it.id);
    }
    return [...changed];
  }

  // ------------------------------------------------------------------ what follows a change
  // A follower is registered by the package that owns the content, before its code is loaded:
  //   id, title                what it is called, for a person ("Teardrops")
  //   needs: [global]          the code it settles with; before, settle and arrived get it after their arguments
  //   reads(project, docs)     whether these documents hold its content. Content whose code is not here refuses a change.
  //   stage                    its place in the order: a typed value, an object, a copy of objects, the library
  //   before(work)             ahead of the change; work.gesture: write nothing, the change may still be given up
  //   settle(work)             -> {did, notes: [text], moved: a copy changed, held: [ids of what it made again], touched: hints, unknown}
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
  /** Whether anything in these documents can follow a change of them. */
  const follows = (project, docs = project.documents) => followers.some(f => reads(f, project, docs));
  const absent = (project, docs) => followers.filter(f => lacks(f).length && reads(f, project, docs));
  /** Why these documents take no edit yet: what follows it is not loaded (needs: the code to load). Null when all is here,
   *  or cannot be (failed). */
  function unready(project, docs = project.documents, failed = null) {
    const gone = absent(project, docs).filter(f => !failed || !lacks(f).some(name => failed(name)));
    return gone.length ? {code: "code", needs: [...new Set(gone.flatMap(lacks))],
      reason: gone.map(f => f.title).join(" and ") + " cannot follow this edit until their code has loaded. Nothing was changed. Try again."} : null;
  }

  /** The code still to load before a change of this design can be followed, by global name: a host loads it with the
   *  design, and with the definitions that parts can be placed from. brought: {documents, library}, what an edit is about to
   *  bring into it; then only what follows that. Without a project: the code of every follower. */
  function needs(project, brought) {
    if (!project) return [...new Set(followers.flatMap(lacks))];
    const {documents = [], library = brought ? [] : project.library} = brought || {}, all = brought ? {documents: [...project.documents, ...documents], library: [...project.library, ...library]} : project;
    const placed = {kind: "schematic", items: library.map(d => ({def: d?.id}))};
    return unready(all, [...brought && !library.length ? documents : all.documents, placed])?.needs || [];
  }

  // The documents edited without all that follows, of each project.
  const behind = new WeakMap(), behindOf = project => [...behind.get(project) || []].filter(d => project.documents.includes(d));
  function leave(project, docs) {
    if (!behind.has(project)) behind.set(project, new Set());
    const known = behind.get(project), fresh = docs.filter(d => !known.has(d)), left = absent(project, fresh);
    for (const d of fresh) if (left.some(f => reads(f, project, [d]))) known.add(d);
    return left.map(f => f.title);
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

  const docIdOf = value => typeof value === "string" ? value : value?.id || "";
  function addDocIds(out, list) {
    if (!list) return;
    if (typeof list === "string" || typeof list.id === "string") { const id = docIdOf(list); if (id) out.add(id); return; }
    if (typeof list[Symbol.iterator] === "function") for (const x of list) { const id = docIdOf(x); if (id) out.add(id); }
  }
  function hintTouchesDoc(h) {
    return !!h && typeof h === "object" && !h.kind && !!h.doc &&
      !!(h.items?.length || h.fields === true || h.fields?.length || (!("items" in h) && !("fields" in h)));
  }
  function addHintDocs(out, hint) {
    if (!hint) return;
    for (const h of Array.isArray(hint) ? hint.flat(Infinity) : [hint]) {
      if (hintTouchesDoc(h)) { const id = docIdOf(h.doc); if (id) out.add(id); }
    }
  }
  function addFollowerDocs(out, r) {
    if (!r) return;
    addHintDocs(out, r.touched);
    if (Array.isArray(r.did)) {
      for (const e of r.did) {
        if (!e || typeof e !== "object" || !e.doc) continue;
        if (e.items?.length || e.teardrops?.length || e.followed?.length || e.meanders || e.changed || e.items?.message || e.items?.overridden) {
          const id = docIdOf(e.doc);
          if (id) out.add(id);
        }
      }
    }
  }
  function addId(out, value) {
    const id = typeof value === "string" ? value : value?.id;
    if (typeof id === "string" && id) out.add(id);
  }
  function addIds(out, list) {
    if (!list) return;
    if (typeof list === "string" || typeof list.id === "string") { addId(out, list); return; }
    if (typeof list[Symbol.iterator] === "function") for (const x of list) addId(out, x);
  }
  function addHintIds(out, hint) {
    if (!hint) return;
    for (const h of Array.isArray(hint) ? hint.flat(Infinity) : [hint]) {
      if (!h) continue;
      if (typeof h === "string" || h.kind) { addId(out, h); continue; }
      addIds(out, h.items);
      if (Array.isArray(h.library)) addIds(out, h.library);
      if ((h.fields === true || h.fields?.length) && h.doc) addId(out, h.doc);
    }
  }

  // ------------------------------------------------------------------ collab & host policy gates
  function collabClosed(ids) {
    const policy = collab();
    if (!policy) return "";
    for (const id of ids) {
      if (typeof policy.guardDocument === "function") {
        const why = policy.guardDocument(id, {silent: true});
        if (why) return why;
      } else if (typeof policy.isDocumentBlocked === "function" && policy.isDocumentBlocked(id)) {
        return "Document " + id + " is locked by another editing session.";
      }
    }
    return "";
  }
  function collabHeld(ids) {
    const policy = collab();
    return typeof policy?.guardObjects === "function" ? policy.guardObjects(ids, {silent: true}) || "" : "";
  }
  const hasClosedGate = host => {
    const c = collab();
    return typeof host.closed === "function" || typeof c?.guardDocument === "function" || typeof c?.isDocumentBlocked === "function";
  };
  const hasHeldGate = host => typeof host.held === "function" || typeof collab()?.guardObjects === "function";
  const askHeld = (host, ids) => typeof host.held === "function" ? host.held(ids) || "" : collabHeld(ids);
  const upfrontDocs = work => Array.isArray(work.documents) ? work.documents : work.doc ? [docIdOf(work.doc)].filter(Boolean) : [];
  function checkClosed(host, work, ids, checkedDocs, callWhenEmpty = false) {
    const fresh = [];
    if (ids) {
      for (const x of ids) {
        const id = docIdOf(x);
        if (id && (!checkedDocs || !checkedDocs.has(id))) {
          if (checkedDocs) checkedDocs.add(id);
          fresh.push(id);
        }
      }
    }
    if (!fresh.length) {
      if (!callWhenEmpty || typeof host.closed !== "function") return null;
      const reason = host.closed({...work, documents: work.documents || []});
      return reason ? {code: "closed", reason} : null;
    }
    const reason = (typeof host.closed === "function" && host.closed({...work, documents: fresh})) || collabClosed(fresh);
    return reason ? {code: "closed", reason} : null;
  }
  function checkHeld(host, items, {unknownAll = false, seen = null} = {}) {
    if (!hasHeldGate(host)) return null;
    if (items == null) {
      if (!unknownAll) return null;
      const reason = askHeld(host, null);
      return reason ? {code: "held", items: null, reason} : null;
    }
    const ids = new Set();
    addIds(ids, items);
    const fresh = seen ? [...ids].filter(id => !seen.has(id)) : [...ids];
    if (!fresh.length) return null;
    if (seen) for (const id of fresh) seen.add(id);
    const reason = askHeld(host, fresh);
    return reason ? {code: "held", items: fresh, reason} : null;
  }

  // ------------------------------------------------------------------ the change
  const blocked = project => R().blocked(project) ? R().message(project) : "";
  function refusal(work, checkedDocs) {
    const revision = work.host.released ? "" : blocked(work.project);
    if (revision) return {code: "revision", reason: revision};
    return checkClosed(work.host, work, upfrontDocs(work), checkedDocs, true);
  }
  function begin(host, {documents, doc, items, scoped = false, gesture = false} = {}) {
    const work = {host, project: host.project(), documents, doc, items, scoped, gesture, journal: host.journal?.(), checkedDocs: new Set()};
    // (A gesture is asked once it is done: until then it changes nothing for good, unless its items are already held.)
    const near = documents && work.project.documents.filter(d => documents.includes(d.id));
    const no = (!gesture && refusal(work, work.checkedDocs)) || checkHeld(host, work.items, {unknownAll: !gesture && scoped}) || unready(work.project, near || work.project.documents, host.failed);
    if (no) return {refused: no};
    const before = () => { for (const f of followers) if (f.before && !lacks(f).length) f.before(work, ...code(f)); };
    if (gesture) before();
    work.state = host.mark();
    work.project = host.project();
    work.beforeDocIds = new Set((work.project?.documents || []).map(d => d?.id).filter(Boolean));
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
    const checkedDocs = new Set(work.checkedDocs), checkedHeld = new Set();
    let refused = null, copied = false, unknown = false, caught = [];
    const stop = no => { refused = no; throw refused; };
    const settle = () => {
      if (work.gesture) { const no = refusal(work, checkedDocs); if (no) stop(no); }
      change?.();
      const project = work.project = host.project();
      if (typeof touched === "function") touched = touched();
      work.touched = hintOf(touched, work.doc);
      // Before anything settles: what settling does to a locked object follows from the edit.
      const locked = host.lockedChanges(state, work.touched), broken = L().refused(locked);
      for (const c of locked) asked.set(c.before.id, JSON.stringify(c.after));
      if (broken.length) stop({code: "locked", items: broken, reason: L().message(broken)});
      let mutated = null, unknownDiff = false;
      if (hasHeldGate(host)) {
        mutated = new Set();
        addIds(mutated, work.items);
        addHintIds(mutated, work.touched);
        const diffed = typeof host.changedIds === "function" ? host.changedIds(state, work.touched) : undefined;
        if (diffed === null) unknownDiff = true;
        else addIds(mutated, diffed);
      }
      work.docs = documentsOf(work);
      if (hasClosedGate(host)) {
        const mutatedDocs = new Set();
        addDocIds(mutatedDocs, work.docs);
        addHintDocs(mutatedDocs, work.touched);
        if (work.touched && typeof host.documents === "function") addDocIds(mutatedDocs, host.documents(state, work.touched));
        const curDocIds = new Set((project.documents || []).map(d => d?.id).filter(Boolean));
        for (const id of work.beforeDocIds || []) if (!curDocIds.has(id)) mutatedDocs.add(id);
        if (mutated?.size) {
          for (const id of curDocIds) if (mutated.has(id)) mutatedDocs.add(id);
          for (const id of work.beforeDocIds || []) if (mutated.has(id)) mutatedDocs.add(id);
        }
        const closedNo = checkClosed(host, work, mutatedDocs, checkedDocs, false);
        if (closedNo) stop(closedNo);
      }
      if (mutated) {
        if (unknownDiff) {
          const no = checkHeld(host, null, {unknownAll: true});
          if (no) stop(no);
        }
        const no = checkHeld(host, mutated, {seen: checkedHeld});
        if (no) stop(no);
      }
      work.designators = designators;
      // A draft opened or started can hold boards another program left behind.
      work.reopened = !R().sameState(work.draft, R().draftState(project));
      work.defs = () => host.defs?.() ?? new Map(project.library.map(d => [d.id, d]));
      work.report = error => host.report?.(error);
      const wide = !work.touched || [work.touched].flat().some(h => h?.library), reached = wide ? project.documents : work.docs, no = unready(project, reached, host.failed);
      if (no) stop(no);
      const late = behindOf(project), declared = work.touched;
      if (late.length && !absent(project, late).length) { caught = late; work.docs = [...new Set([...work.docs, ...late])]; work.touched = undefined; }
      work.reached = reached;
      let ranFollower = false;
      const followerDocs = new Set();
      for (const f of followers) {
        if (!f.settle || lacks(f).length) continue;
        ranFollower = true;
        const r = f.settle(work, ...code(f));
        if (!r) continue;
        followed.set(f.id, r.did);
        if (r.notes) notes.push(...r.notes);
        if (r.moved) copied = true;
        if (r.unknown) unknown = true;
        if (r.touched?.length) more.push(...r.touched);
        addFollowerDocs(followerDocs, r);
        if (hasHeldGate(host)) {
          const followerIds = new Set();
          addIds(followerIds, r.held);
          addHintIds(followerIds, r.touched);
          if (Array.isArray(r.did)) for (const e of r.did) if (e?.items?.length) addIds(followerIds, e.items);
          const heldNo = checkHeld(host, followerIds, {seen: checkedHeld});
          if (heldNo) stop(heldNo);
        }
      }
      work.touched = declared;
      if (ranFollower) {
        const afterTouched = declared && more.length ? [declared, more].flat() : declared;
        if (hasClosedGate(host)) {
          if (typeof host.documents === "function") addDocIds(followerDocs, host.documents(state, afterTouched));
          const afterDocIds = new Set((project.documents || []).map(d => d?.id).filter(Boolean));
          for (const id of work.beforeDocIds || []) if (!afterDocIds.has(id)) followerDocs.add(id);
          const closedNo = checkClosed(host, work, followerDocs, checkedDocs, false);
          if (closedNo) stop(closedNo);
        }
        if (hasHeldGate(host) && typeof host.changedIds === "function") {
          const after = host.changedIds(state, afterTouched);
          const heldNo = after === null
            ? checkHeld(host, null, {unknownAll: true})
            : checkHeld(host, after, {seen: checkedHeld});
          if (heldNo) stop(heldNo);
        }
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
    // What settling changed it declares itself (WaffleJournal.wrote); a settling that failed cannot say.
    const named = unknown ? undefined : work.touched;
    const result = {touched: named && more.length ? [named, more].flat() : named, followed, notes,
      released: R().newReleases(work.frozen, work.project.revisions)};
    if (copied) L().settled(host.lockedChanges(state, result.touched).filter(c => asked.get(c.before.id) !== JSON.stringify(c.after)));
    if (record?.(result, work) === false) return {refused: {code: "host", reason: ""}};
    for (const d of caught) behind.get(work.project).delete(d);
    result.left = leave(work.project, work.reached);
    return result;
  }
  function run(host, change, o = {}) {
    const work = begin(host, o);
    return work.refused ? work : finish(work, {...o, change});
  }

  /** For a change that nothing follows, made to the design as a whole (number fields worked out for it): locks,
   *  revision, closed documents, and held objects. Returns the refusal, or null. */
  function judge(host, state) {
    const broken = L().refused(host.lockedChanges(state));
    if (broken.length) return {code: "locked", items: broken, reason: L().message(broken)};
    const rev = host.released ? host.released(state) : (host.project ? blocked(host.project()) : "");
    if (rev) return {code: "revision", reason: rev};
    if (hasClosedGate(host)) {
      const docs = new Set();
      if (typeof host.documents === "function") addDocIds(docs, host.documents(state));
      const wasDocs = state?.was?.documents || state?.documents, nowDocs = host.project?.()?.documents;
      if (Array.isArray(wasDocs) && Array.isArray(nowDocs)) {
        const curIds = new Set(nowDocs.map(d => d?.id).filter(Boolean));
        for (const d of wasDocs) { const id = docIdOf(d); if (id && !curIds.has(id)) docs.add(id); }
      }
      const closedNo = checkClosed(host, {host, project: host.project?.(), documents: [...docs]}, docs, new Set(), false);
      if (closedNo) return closedNo;
    }
    if (hasHeldGate(host) && typeof host.changedIds === "function") {
      const ids = host.changedIds(state);
      const heldNo = ids === null ? checkHeld(host, null, {unknownAll: true}) : checkHeld(host, ids);
      if (heldNo) return heldNo;
    }
    return null;
  }

  /** What moves with a change that was settled where it was made (a collaborator's edit, a number worked out later, a
   *  project shown). It is part of that change, and no edit of this person. Returns the hints of what moved. */
  const arrived = (project, touched) => followers.flatMap(f => f.arrived && !lacks(f).length ? f.arrived(project, touched, ...code(f)) : []);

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
      return {did, unknown,
        held: did.flatMap(r => [
          ...(r.teardrops || []),
          ...(r.followed || []).map(i => i.id),
          ...(r.library || []).map(d => d.id),
          ...(r.meanders ? (Array.isArray(r.meanders) ? (r.meanders.length ? [r.doc?.id, ...r.meanders] : []) : [r.doc?.id]) : [])
        ]),
        touched: work.reopened ? B.followDimensions(project) : []};
    },
    arrived: (project, touched, B) => B.followDimensions(project, touched)});

  return Object.freeze({follower, needs, follows, hintOf, unready, diffProjectIds, begin, finish, run, judge, arrived});
})();
