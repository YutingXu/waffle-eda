"use strict";
// Revision record identity, validation, and edit lock (app/kernel/records/revision-record.js).
globalThis.WaffleRevisionRecord = (() => {
  const LIMIT = Object.freeze({revisions: 500, notes: 4000, letter: 8, chunks: 2000000, chunk: 4 * 1048576});
  const LABEL = {draft: "Draft", released: "Released", obsolete: "Obsolete"}, STATUS = Object.freeze(Object.keys(LABEL));
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v), str = v => typeof v === "string", fail = m => { throw Object.assign(Error(m), {quiet: true}); };
  const working = p => { const w = p?.revision; return str(w) && w.trim() ? {letter: w.trim(), status: "draft", legacy: true} : plain(w) && str(w.letter) && w.letter.trim() ? w : null; };
  const isDraft = w => w?.status === "draft" && !w.legacy, workingId = p => p?.revision?.id ?? null;
  const follows = new WeakMap(), earlier = new WeakMap(), refusals = new WeakSet();
  const follow = p => { follows.set(p, (follows.get(p) || 0) + 1); };
  const draftState = p => ({projectId: p?.id, workingId: workingId(p), workingStatus: p?.revision?.status ?? null, workingLetter: workingId(p) === null ? working(p)?.letter : undefined, follow: follows.get(p)});
  const sameState = (a, b) => ["projectId", "workingId", "workingStatus", "workingLetter"].every(k => a[k] === b[k]);
  function carryDraft(proj, rec) {
    const states = [...earlier.get(proj.revision) ?? []], was = draftState(proj);
    if (was.workingId === null && !sameState(was, draftState({...proj, revision: rec}))) states.push(was);
    if (states.length) earlier.set(rec, states); return rec;
  }
  const lineage = p => ({follow: follows.get(p), earlier: earlier.get(p.revision)});
  const resume = (p, {follow: f, earlier: s} = {}) => { if (f) follows.set(p, f); if (s) earlier.set(p.revision, s); };
  const sameDraft = (held, p) => (held.workingId !== null ? held.workingId === workingId(p) : [draftState(p), ...earlier.get(p?.revision) ?? []].some(s => sameState(held, s) && held.follow === s.follow));
  const returnsToDraft = (held, p) => held.workingId === workingId(p) && sameDraft(held, p);
  const list = p => (Array.isArray(p?.revisions) ? p.revisions.filter(r => plain(r) && str(r.id) && str(r.letter)) : []);
  const normalizeLetter = l => String(l ?? "").replace(/\s+/g, " ").trim().toUpperCase();
  function lookup(p, ref) {
    const all = list(p), id = plain(ref) ? ref.id : ref, w = working(p);
    if (isDraft(w)) all.push(w);
    const entry = id && all.find(r => r.id === id);
    if (entry || (plain(ref) && id)) return entry || null;
    const key = String((plain(ref) ? ref.letter : ref) ?? "").trim(); if (!key) return null;
    const byLetter = l => { const exact = all.filter(r => r.letter === l), nk = normalizeLetter(l), ms = exact.length ? exact : all.filter(r => normalizeLetter(r.letter) === nk); if (ms.length > 1) fail("Revision " + l + " is ambiguous. Use its revision ID."); return ms[0] || null; };
    const short = key.replace(/^rev(ision)?\s*/i, "");
    return byLetter(key) || (short && short !== key ? byLetter(short) : null);
  }
  const resolve = (p, ref) => { const e = lookup(p, ref); if (e && ref?.root != null && ref.root !== e.root) fail("The selected revision no longer matches its snapshot."); return e; };
  const find = (p, ref) => { const e = resolve(p, ref); return e === p?.revision ? null : e; };
  const isOpen = (p, ref) => isDraft(p?.revision) && resolve(p, ref) === p.revision;
  const workingCopies = (p, w = working(p)) => (!w || w.legacy || w.status === "draft" ? [] : list(p).filter(r => r.status !== "draft" && (w.id ? r.id === w.id : r.letter === w.letter)));
  const locked = p => { const w = working(p); return !!w && w.status != null && w.status !== "draft"; };
  const frozen = rows => (Array.isArray(rows) ? rows.filter(r => plain(r) && r.status !== "draft") : []);
  const releasedIds = rows => new Set(frozen(rows).map(r => r.id)), newReleases = (beforeIds, rows) => frozen(rows).filter(r => !beforeIds.has(r.id));
  let permitted = null;
  const allow = (fn, p) => { const prev = permitted; permitted = p; try { return fn(); } finally { permitted = prev; } };
  const blocked = p => p !== permitted && locked(p);
  const statusLabel = s => (Object.hasOwn(LABEL, s) ? LABEL[s] : typeof s === "string" && s ? s : "Draft");
  const message = (p, next) => { const w = working(p); return "Rev " + w.letter + " is " + statusLabel(w.status).toLowerCase() + " and read-only. " + (next ? "Project › Start a new revision… starts Rev " + next + "." : "Start a new revision to edit it."); };
  const refuse = p => { const e = Object.assign(Error(message(p)), {quiet: true}); refusals.add(e); throw e; }, refused = e => refusals.has(e);
  function commit(p, fn, takeBack) {
    if (blocked(p)) refuse(p);
    const before = releasedIds(p.revisions), res = fn();
    if (p === permitted) return res;
    const [added] = newReleases(before, p.revisions);
    if (!locked(p) && !added) return res;
    takeBack?.(); refuse(locked(p) ? p : {revision: added});
  }
  const fromLabel = (p, r) => !r?.from ? null : !r.fromId ? "Rev " + r.from : (list(p).some(x => x.id === r.fromId) || working(p)?.id === r.fromId ? "Rev " + r.from : "a deleted draft");
  const fields = p => { const w = working(p); return w ? {Revision: w.letter, RevisionStatus: statusLabel(w.status), RevisionDate: w.date || "", RevisionNotes: w.notes || "", RevisionFrom: w.from || ""} : {}; };
  const checkDraftId = (p, w = working(p)) => { if (w?.status === "draft" && w.id && list(p).some(r => r.id === w.id)) fail("Board revisions: the open draft needs a unique id."); };
  function validate(p) {
    const bad = m => fail("Board revisions: " + m), newer = !!(p?.atriumCompat?.newer || p?.atriumCompat?.readOnly);
    const statusOK = s => STATUS.includes(s) || (newer && str(s) && s.length <= 40), hex32 = s => str(s) && /^[0-9a-f]{32}$/.test(s);
    if (p?.revision != null && !str(p.revision)) {
      const w = p.revision;
      if (!plain(w) || !str(w.letter) || !w.letter.trim() || w.letter.length > LIMIT.letter + 32) bad("project.revision needs a letter.");
      if (w.status != null && !statusOK(w.status)) bad("the working revision status must be draft, released or obsolete.");
      if (w.notes != null && (!str(w.notes) || w.notes.length > LIMIT.notes)) bad("revision notes must be text of at most " + LIMIT.notes + " characters.");
      for (const k of ["date", "from", "issued"]) if (w[k] != null && (!str(w[k]) || w[k].length > 40)) bad("revision " + k + " must be short text.");
      for (const k of ["id", "fromId"]) if (w[k] != null && (!str(w[k]) || !w[k] || w[k].length > 300)) bad("revision " + k + " must be an id.");
    }
    if (p?.revisions != null) {
      if (!Array.isArray(p.revisions) || p.revisions.length > LIMIT.revisions) bad("project.revisions must be a list of at most " + LIMIT.revisions + ".");
      checkDraftId(p); const ids = new Set();
      for (const r of p.revisions) {
        if (!plain(r) || !str(r.id) || !r.id || r.id.length > 300 || ids.has(r.id)) bad("each revision needs a unique id."); ids.add(r.id);
        if (!str(r.letter) || !r.letter.trim() || r.letter.length > 40) bad("each revision needs a letter.");
        if (!statusOK(r.status)) bad("Rev " + r.letter + " has an unknown status.");
        if (!hex32(r.root)) bad("Rev " + r.letter + " has no snapshot.");
        if (r.notes != null && (!str(r.notes) || r.notes.length > LIMIT.notes)) bad("Rev " + r.letter + " notes are too long.");
        if (r.assets != null && (!Array.isArray(r.assets) || r.assets.some(a => !plain(a) || !str(a.sha256)))) bad("Rev " + r.letter + " names its assets wrongly.");
      }
    }
    if (p?.revisionStore != null) {
      if (!plain(p.revisionStore)) bad("project.revisionStore must be an object.");
      const ks = Object.keys(p.revisionStore); if (ks.length > LIMIT.chunks) bad("the revision store is too large.");
      for (const k of ks) if (!hex32(k) || !str(p.revisionStore[k]) || p.revisionStore[k].length > LIMIT.chunk) bad("the revision store has an invalid chunk.");
    }
    return p;
  }
  const windowData = Object.freeze(["revisionsUnavailable", "revisionAssets"]), snapshotData = Object.freeze(["revisionStore", ...windowData]), history = Object.freeze(["revisions", ...snapshotData]);
  const withoutSnapshotData = proj => { const img = {...proj}; for (const f of snapshotData) delete img[f]; return img; };
  return Object.freeze({LIMIT, STATUS, windowData, snapshotData, history, withoutSnapshotData, working, workingId, draftState, sameState, carryDraft, sameDraft, returnsToDraft, follow, lineage, resume, workingCopies, list, find, isDraft, isOpen, locked, releasedIds, newReleases, blocked, allow, commit, refused, message, statusLabel, normalizeLetter, fromLabel, fields, checkDraftId, validate});
})();
