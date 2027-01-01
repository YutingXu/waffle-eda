"use strict";
// Unified design commit pipeline (app/kernel/transactions/commit.js): locks, collab policy, followers, revision guard.
globalThis.WaffleCommit = (() => {
  const R = () => globalThis.WaffleRevisionRecord, L = () => globalThis.Waffle.locks;
  const collab = () => globalThis.WaffleKernelHost?.collab?.() || null;

  // Canonical structural diff of object/document/library IDs changed between two project snapshots.
  // Skips derived live pour caches (matching collab-crdt.js) while comparing authored document metadata.
  const DERIVED_PCB_DRAWING = new Set(["pourSignatures", "pourBoardSignatures", "pourSignatureVersion", "importedPourSignature", "pourUnverified"]);
  const isDerivedPcbKey = k => k !== "pours" && k !== "sourceHatchSignature" &&
    (globalThis.WaffleCopper?.isDerived ? globalThis.WaffleCopper.isDerived(k) : DERIVED_PCB_DRAWING.has(k) || /^wafflePourUnverified(?:[1-9][0-9]*)?$/.test(k));
  const hasStaticArtworkPours = d => !!d && typeof d === "object" && !Array.isArray(d) &&
    d.sourceFill !== true && Array.isArray(d.pours) && d.pours.some(r => r && r.polygon == null);
  function authoredPcbDrawing(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const sourceFill = v.sourceFill === true, dropSourceFill = sourceFill && v.sourceHatchSignature === undefined;
    const staticPours = Array.isArray(v.pours) && !sourceFill ? v.pours.filter(r => r && r.polygon == null) : null;
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] === undefined || isDerivedPcbKey(k) || (k === "sourceFill" && dropSourceFill)) continue;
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
      if (k === "pcbDrawing" && doc.kind === "pcb") { const d = authoredPcbDrawing(doc[k]); if (d !== undefined) out[k] = d; continue; }
      out[k] = doc[k];
    }
    return JSON.stringify(out);
  }
  function diffProjectIds(was, now, onlyIds = null) {
    const want = onlyIds == null ? null : (onlyIds instanceof Set ? onlyIds : new Set(onlyIds));
    if (want && !want.size) return [];
    const changed = new Set(), keep = id => typeof id === "string" && id && (!want || want.has(id));
    const diffList = (a = [], b = []) => {
      const before = new Map(), seen = new Set();
      for (const o of a || []) if (keep(o?.id)) before.set(o.id, o);
      for (const o of b || []) {
        const id = o?.id; if (!keep(id)) continue;
        seen.add(id); const prev = before.get(id);
        if (!prev || (prev !== o && JSON.stringify(prev) !== JSON.stringify(o))) changed.add(id);
      }
      for (const id of before.keys()) if (!seen.has(id)) changed.add(id);
    };
    diffList(was?.library, now?.library);
    const oldDocs = new Map((was?.documents || []).filter(d => d?.id).map(d => [d.id, d]));
    const newDocs = new Map((now?.documents || []).filter(d => d?.id).map(d => [d.id, d]));
    for (const [id, d] of oldDocs) {
      const next = newDocs.get(id);
      if (!next) { if (keep(id)) changed.add(id); for (const it of d.items || []) if (keep(it?.id)) changed.add(it.id); continue; }
      if (keep(id) && d !== next && docMetaJSON(d) !== docMetaJSON(next)) changed.add(id);
      diffList(d.items, next.items);
    }
    for (const [id, d] of newDocs) if (!oldDocs.has(id)) {
      if (keep(id)) changed.add(id);
      for (const it of d.items || []) if (keep(it?.id)) changed.add(it.id);
    }
    return [...changed];
  }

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
  const docIdOf = v => typeof v === "string" ? v : v?.id || "";
  function addDocIds(out, list) {
    if (!list) return;
    if (typeof list === "string" || typeof list.id === "string") { const id = docIdOf(list); if (id) out.add(id); return; }
    if (typeof list[Symbol.iterator] === "function") for (const x of list) { const id = docIdOf(x); if (id) out.add(id); }
  }
  const hintTouchesDoc = h => !!h && typeof h === "object" && !h.kind && !!h.doc && !!(h.items?.length || h.fields === true || h.fields?.length || (!("items" in h) && !("fields" in h)));
  function addHintDocs(out, hint) {
    if (!hint) return;
    for (const h of Array.isArray(hint) ? hint.flat(Infinity) : [hint]) if (hintTouchesDoc(h)) { const id = docIdOf(h.doc); if (id) out.add(id); }
  }
  function addFollowerDocs(out, r) {
    if (!r) return;
    addHintDocs(out, r.touched);
    if (Array.isArray(r.did)) for (const e of r.did) if (e && typeof e === "object" && e.doc && (e.items?.length || e.teardrops?.length || e.followed?.length || e.meanders || e.changed || e.items?.message || e.items?.overridden)) {
      const id = docIdOf(e.doc); if (id) out.add(id);
    }
  }
  const addId = (out, v) => { const id = typeof v === "string" ? v : v?.id; if (typeof id === "string" && id) out.add(id); };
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
  function collabClosed(ids) {
    const p = collab(); if (!p) return "";
    for (const id of ids) {
      if (typeof p.guardDocument === "function") { const why = p.guardDocument(id, {silent: true}); if (why) return why; }
      else if (typeof p.isDocumentBlocked === "function" && p.isDocumentBlocked(id)) return "Document " + id + " is locked by another editing session.";
    }
    return "";
  }
  const collabHeld = ids => typeof collab()?.guardObjects === "function" ? collab().guardObjects(ids, {silent: true}) || "" : "";
  const hasClosedGate = host => { const c = collab(); return typeof host.closed === "function" || typeof c?.guardDocument === "function" || typeof c?.isDocumentBlocked === "function"; };
  const hasHeldGate = host => typeof host.held === "function" || typeof collab()?.guardObjects === "function";
  const askHeld = (host, ids) => typeof host.held === "function" ? host.held(ids) || "" : collabHeld(ids);
  const upfrontDocs = w => Array.isArray(w.documents) ? w.documents : w.doc ? [docIdOf(w.doc)].filter(Boolean) : [];
  function checkClosed(host, work, ids, checkedDocs, callWhenEmpty = false) {
    const fresh = [];
    if (ids) for (const x of ids) { const id = docIdOf(x); if (id && (!checkedDocs || !checkedDocs.has(id))) { checkedDocs?.add(id); fresh.push(id); } }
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
    if (items == null) { if (!unknownAll) return null; const reason = askHeld(host, null); return reason ? {code: "held", items: null, reason} : null; }
    const ids = new Set(); addIds(ids, items);
    const fresh = seen ? [...ids].filter(id => !seen.has(id)) : [...ids];
    if (!fresh.length) return null;
    if (seen) for (const id of fresh) seen.add(id);
    const reason = askHeld(host, fresh);
    return reason ? {code: "held", items: fresh, reason} : null;
  }
  const blocked = p => (R().blocked(p) ? R().message(p) : "");
  function refusal(w, checkedDocs) {
    const rev = w.host.released ? "" : blocked(w.project);
    return rev ? {code: "revision", reason: rev} : checkClosed(w.host, w, upfrontDocs(w), checkedDocs, true);
  }
  function begin(host, {documents, doc, items, scoped = false, gesture = false} = {}) {
    const work = {host, project: host.project(), documents, doc, items, scoped, gesture, journal: host.journal?.(), checkedDocs: new Set()};
    const near = documents && work.project.documents.filter(d => documents.includes(d.id));
    const no = (!gesture && refusal(work, work.checkedDocs)) || checkHeld(host, work.items, {unknownAll: !gesture && scoped}) || unready(work.project, near || work.project.documents, host.failed);
    if (no) return {refused: no};
    const before = () => { for (const f of followers) if (f.before && !lacks(f).length) f.before(work, ...code(f)); };
    if (gesture) before();
    work.state = host.mark(); work.project = host.project(); work.journal = host.journal?.();
    work.beforeDocIds = new Set((work.project?.documents || []).map(d => d?.id).filter(Boolean));
    work.frozen = R().releasedIds(work.project.revisions); work.draft = R().draftState(work.project); work.locked = R().locked(work.project);
    if (!gesture) try { before(); } catch (e) { host.putBack(work.state, "rollback", e); throw e; }
    return work;
  }
  function finish(work, {change, touched, designators, record} = {}) {
    const {host, state} = work, notes = [], followed = new Map(), more = [], asked = new Map();
    const checkedDocs = new Set(work.checkedDocs), checkedHeld = new Set();
    let refused = null, copied = false, unknown = false, caught = [];
    const stop = no => { refused = no; throw refused; };
    const settle = () => {
      if (work.gesture) { const no = refusal(work, checkedDocs); if (no) stop(no); }
      change?.();
      const project = work.project = host.project();
      if (typeof touched === "function") touched = touched();
      work.touched = hintOf(touched, work.doc);
      const locked = host.lockedChanges(state, work.touched), broken = L().refused(locked);
      for (const c of locked) asked.set(c.before.id, JSON.stringify(c.after));
      if (broken.length) stop({code: "locked", items: broken, reason: L().message(broken)});
      let mutated = null, unknownDiff = false;
      if (hasHeldGate(host)) {
        mutated = new Set(); addIds(mutated, work.items); addHintIds(mutated, work.touched);
        const diffed = typeof host.changedIds === "function" ? host.changedIds(state, work.touched) : undefined;
        if (diffed === null) unknownDiff = true; else addIds(mutated, diffed);
      }
      work.docs = documentsOf(work);
      if (hasClosedGate(host)) {
        const mutatedDocs = new Set(); addDocIds(mutatedDocs, work.docs); addHintDocs(mutatedDocs, work.touched);
        if (work.touched && typeof host.documents === "function") addDocIds(mutatedDocs, host.documents(state, work.touched));
        const curDocIds = new Set((project.documents || []).map(d => d?.id).filter(Boolean));
        for (const id of work.beforeDocIds || []) if (!curDocIds.has(id)) mutatedDocs.add(id);
        if (mutated?.size) { for (const id of curDocIds) if (mutated.has(id)) mutatedDocs.add(id); for (const id of work.beforeDocIds || []) if (mutated.has(id)) mutatedDocs.add(id); }
        const closedNo = checkClosed(host, work, mutatedDocs, checkedDocs, false); if (closedNo) stop(closedNo);
      }
      if (mutated) {
        if (unknownDiff) { const no = checkHeld(host, null, {unknownAll: true}); if (no) stop(no); }
        const no = checkHeld(host, mutated, {seen: checkedHeld}); if (no) stop(no);
      }
      work.designators = designators; work.reopened = !R().sameState(work.draft, R().draftState(project));
      work.defs = () => host.defs?.() ?? new Map(project.library.map(d => [d.id, d])); work.report = e => host.report?.(e);
      const wide = !work.touched || [work.touched].flat().some(h => h?.library), reached = wide ? project.documents : work.docs, no = unready(project, reached, host.failed);
      if (no) stop(no);
      const late = behindOf(project), declared = work.touched;
      if (late.length && !absent(project, late).length) { caught = late; work.docs = [...new Set([...work.docs, ...late])]; work.touched = undefined; }
      work.reached = reached;
      let ranFollower = false;
      const followerDocs = new Set();
      for (const f of followers) {
        if (!f.settle || lacks(f).length) continue;
        ranFollower = true; const r = f.settle(work, ...code(f)); if (!r) continue;
        followed.set(f.id, r.did); if (r.notes) notes.push(...r.notes); if (r.moved) copied = true; if (r.unknown) unknown = true;
        if (r.touched?.length) more.push(...r.touched);
        addFollowerDocs(followerDocs, r);
        if (hasHeldGate(host)) {
          const followerIds = new Set(); addIds(followerIds, r.held); addHintIds(followerIds, r.touched);
          if (Array.isArray(r.did)) for (const e of r.did) if (e?.items?.length) addIds(followerIds, e.items);
          const heldNo = checkHeld(host, followerIds, {seen: checkedHeld}); if (heldNo) stop(heldNo);
        }
      }
      work.touched = declared;
      if (ranFollower) {
        const afterTouched = declared && more.length ? [declared, more].flat() : declared;
        if (hasClosedGate(host)) {
          if (typeof host.documents === "function") addDocIds(followerDocs, host.documents(state, afterTouched));
          const afterDocIds = new Set((project.documents || []).map(d => d?.id).filter(Boolean));
          for (const id of work.beforeDocIds || []) if (!afterDocIds.has(id)) followerDocs.add(id);
          const closedNo = checkClosed(host, work, followerDocs, checkedDocs, false); if (closedNo) stop(closedNo);
        }
        if (hasHeldGate(host) && typeof host.changedIds === "function") {
          const after = host.changedIds(state, afterTouched);
          const heldNo = after === null ? checkHeld(host, null, {unknownAll: true}) : checkHeld(host, after, {seen: checkedHeld});
          if (heldNo) stop(heldNo);
        }
      }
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
  const arrived = (p, touched) => followers.flatMap(f => (f.arrived && !lacks(f).length ? f.arrived(p, touched, ...code(f)) : []));
  const boards = docs => docs.filter(d => d.kind === "pcb");
  follower({id: "board", title: "The board's objects", stage: "object", needs: ["WaffleBoardEdit"],
    reads: (p, docs) => boards(docs).some(d => d.lengthTuning?.meanders?.length || d.items?.some(i => i.kind === "polygon")) || boards(docs).length > 0 && p.library.some(d => d?.mirrorOf),
    settle(work, B) {
      const {project, touched, designators, report} = work, did = []; let unknown = false;
      for (const doc of work.docs) try { did.push({doc, ...B.settle(doc, project, work.defs(), {touched: touched && [touched].flat(), designators, report})}); } catch (e) { report(e); unknown = true; globalThis.Waffle.pruneOrphanMeanders(doc); }
      return {did, unknown,
        held: did.flatMap(r => [...(r.teardrops || []), ...(r.followed || []).map(i => i.id), ...(r.library || []).map(d => d.id),
          ...(r.meanders ? (Array.isArray(r.meanders) ? (r.meanders.length ? [r.doc?.id, ...r.meanders] : []) : [r.doc?.id]) : [])]),
        touched: work.reopened ? B.followDimensions(project) : []};
    },
    arrived: (p, touched, B) => B.followDimensions(p, touched)});
  return Object.freeze({follower, needs, follows, hintOf, unready, diffProjectIds, begin, finish, run, judge, arrived});
})();
