"use strict";
// Unified design commit pipeline (app/kernel/transactions/commit.js): locks, followers, revision guard.
globalThis.WaffleCommit = (() => {
  const R = () => globalThis.WaffleRevisionRecord, L = () => globalThis.Waffle.locks;
  const STAGES = ["value", "object", "copy", "library"], followers = [], behind = new WeakMap();
  function follower(f) {
    if (!STAGES.includes(f.stage)) throw Error("Unknown follower stage " + f.stage + ".");
    const at = followers.findIndex(x => x.id === f.id); if (at >= 0) followers.splice(at, 1);
    followers.push(f); followers.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
  }
  const lacks = f => (f.needs || []).filter(n => !globalThis[n]), code = f => (f.needs || []).map(n => globalThis[n]);
  const reads = (f, p, docs) => !!f.reads?.(p, docs), follows = (p, docs = p.documents) => followers.some(f => reads(f, p, docs));
  const absent = (p, docs) => followers.filter(f => lacks(f).length && reads(f, p, docs));
  function unready(p, docs = p.documents, failed = null) {
    const gone = absent(p, docs).filter(f => !failed || !lacks(f).some(n => failed(n)));
    return gone.length ? {code: "code", needs: [...new Set(gone.flatMap(lacks))], reason: gone.map(f => f.title).join(" and ") + " cannot follow this edit until their code has loaded. Nothing was changed. Try again."} : null;
  }
  function needs(p, brought) {
    if (!p) return [...new Set(followers.flatMap(lacks))];
    const {documents = [], library = brought ? [] : p.library} = brought || {};
    const all = brought ? {documents: [...p.documents, ...documents], library: [...p.library, ...library]} : p;
    return unready(all, [...(brought && !library.length ? documents : all.documents), {kind: "schematic", items: library.map(d => ({def: d?.id}))}])?.needs || [];
  }
  const behindOf = p => [...behind.get(p) || []].filter(d => p.documents.includes(d));
  function leave(p, docs) {
    const known = behind.get(p) || behind.set(p, new Set()).get(p), fresh = docs.filter(d => !known.has(d)), left = absent(p, fresh);
    for (const d of fresh) if (left.some(f => reads(f, p, [d]))) known.add(d);
    return left.map(f => f.title);
  }
  const hintOf = (t, d) => { if (typeof t === "function") t = t(); return !t ? undefined : [t].flat().some(h => h && !h.kind && (h.doc?.items || h.library === true || Array.isArray(h.library) || h.fields)) ? t : {doc: d, items: t}; };
  function documentsOf(work) {
    const {project, host, state, touched} = work, find = id => project.documents.find(d => d.id === id);
    const docs = new Set((work.documents || []).map(find).filter(Boolean));
    for (const h of [touched].flat()) { const d = typeof h?.doc === "string" ? find(h.doc) : h?.doc; if (d && h.items?.length && h.items !== d.items && project.documents.includes(d)) docs.add(d); }
    if (!touched) for (const d of host.documents?.(state) || []) docs.add(d);
    return [...docs];
  }
  const blocked = p => (R().blocked(p) ? R().message(p) : "");
  const refusal = w => { const rev = w.host.released ? "" : blocked(w.project); if (rev) return {code: "revision", reason: rev}; const cl = w.host.closed?.(w); return cl ? {code: "closed", reason: cl} : null; };
  function begin(host, {documents, doc, items, scoped = false, gesture = false} = {}) {
    const work = {host, project: host.project(), documents, doc, items, scoped, gesture, journal: host.journal?.()};
    const near = documents && work.project.documents.filter(d => documents.includes(d.id));
    const no = !gesture && refusal(work) || unready(work.project, near || work.project.documents, host.failed);
    if (no) return {refused: no};
    const before = () => { for (const f of followers) if (f.before && !lacks(f).length) f.before(work, ...code(f)); };
    if (gesture) before();
    work.state = host.mark(); work.project = host.project(); work.journal = host.journal?.();
    work.frozen = R().releasedIds(work.project.revisions); work.draft = R().draftState(work.project); work.locked = R().locked(work.project);
    if (!gesture) try { before(); } catch (e) { host.putBack(work.state, "rollback", e); throw e; }
    return work;
  }
  function finish(work, {change, touched, designators, record} = {}) {
    const {host, state} = work, notes = [], followed = new Map(), more = [], asked = new Map();
    let refused = null, copied = false, unknown = false, caught = [];
    const stop = no => { refused = no; throw refused; };
    const settle = () => {
      if (work.gesture) { const no = refusal(work); if (no) stop(no); }
      change?.();
      const project = work.project = host.project();
      if (typeof touched === "function") touched = touched();
      work.touched = hintOf(touched, work.doc);
      const locked = host.lockedChanges(state, work.touched), broken = L().refused(locked);
      for (const c of locked) asked.set(c.before.id, JSON.stringify(c.after));
      if (broken.length) stop({code: "locked", items: broken, reason: L().message(broken)});
      work.docs = documentsOf(work); work.designators = designators; work.reopened = !R().sameState(work.draft, R().draftState(project));
      work.defs = () => host.defs?.() ?? new Map(project.library.map(d => [d.id, d])); work.report = e => host.report?.(e);
      const wide = !work.touched || [work.touched].flat().some(h => h?.library), reached = wide ? project.documents : work.docs, no = unready(project, reached, host.failed);
      if (no) stop(no);
      const late = behindOf(project), declared = work.touched;
      if (late.length && !absent(project, late).length) { caught = late; work.docs = [...new Set([...work.docs, ...late])]; work.touched = undefined; }
      work.reached = reached;
      for (const f of followers) {
        if (!f.settle || lacks(f).length) continue;
        const r = f.settle(work, ...code(f)); if (!r) continue;
        followed.set(f.id, r.did); if (r.notes) notes.push(...r.notes); if (r.moved) copied = true; if (r.unknown) unknown = true;
        if (r.touched?.length) more.push(...r.touched);
        const held = work.scoped && r.held?.length && host.held?.(r.held); if (held) stop({code: "held", reason: held});
      }
      work.touched = declared;
      const closed = host.released ? host.released(state) : blocked(project); if (closed) stop({code: "revision", reason: closed});
      if (work.scoped && !work.locked && R().locked(project)) {
        const store = globalThis.WaffleRevisionStore; if (!store) throw Error("Load revision history before releasing a design.");
        store.checkWorkingRelease(project);
      }
    };
    try { if (work.journal?.duringEdit) work.journal.duringEdit(settle); else settle(); }
    catch (e) {
      const lock = !refused && R().refused(e); host.putBack(state, refused || lock ? "reject" : "rollback", refused || lock ? undefined : e);
      if (refused) return {refused}; if (lock) return {refused: {code: "revision", reason: e.message}}; throw e;
    }
    const named = unknown ? undefined : work.touched;
    const result = {touched: named && more.length ? [named, more].flat() : named, followed, notes, released: R().newReleases(work.frozen, work.project.revisions)};
    let settled = null;
    if (copied) try { settled = host.lockedChanges(state, result.touched).filter(c => asked.get(c.before.id) !== JSON.stringify(c.after)); } catch (e) { host.putBack(state, "rollback", e); throw e; }
    if (record) {
      let ok; try { ok = record(result, work); } catch (e) { host.putBack(state, "rollback", e); throw e; }
      if (ok === false) { host.putBack(state, "rollback"); return {refused: {code: "host", reason: ""}}; }
    }
    if (settled) L().settled(settled);
    for (const d of caught) behind.get(work.project).delete(d);
    result.left = leave(work.project, work.reached); return result;
  }
  const run = (host, change, o = {}) => { const w = begin(host, o); return w.refused ? w : finish(w, {...o, change}); };
  const judge = (host, state) => { const broken = L().refused(host.lockedChanges(state)), cl = !broken.length && host.released(state); return broken.length ? {code: "locked", items: broken, reason: L().message(broken)} : cl ? {code: "revision", reason: cl} : null; };
  const arrived = (p, touched) => followers.flatMap(f => (f.arrived && !lacks(f).length ? f.arrived(p, touched, ...code(f)) : []));
  const boards = docs => docs.filter(d => d.kind === "pcb");
  follower({id: "board", title: "The board's objects", stage: "object", needs: ["WaffleBoardEdit"],
    reads: (p, docs) => boards(docs).some(d => d.lengthTuning?.meanders?.length || d.items?.some(i => i.kind === "polygon")) || boards(docs).length > 0 && p.library.some(d => d?.mirrorOf),
    settle(work, B) {
      const {project, touched, designators, report} = work, did = []; let unknown = false;
      for (const doc of work.docs) try { did.push({doc, ...B.settle(doc, project, work.defs(), {touched: touched && [touched].flat(), designators, report})}); } catch (e) { report(e); unknown = true; globalThis.Waffle.pruneOrphanMeanders(doc); }
      return {did, unknown, held: did.flatMap(r => r.teardrops), touched: work.reopened ? B.followDimensions(project) : []};
    },
    arrived: (p, touched, B) => B.followDimensions(p, touched)});
  return Object.freeze({follower, needs, follows, hintOf, unready, begin, finish, run, judge, arrived});
})();
