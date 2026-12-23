"use strict";
// Available during validation and native reads, before history or output tools load.
globalThis.WaffleRevisionRecord = (() => {
  const LIMIT = Object.freeze({revisions: 500, notes: 4000, letter: 8, chunks: 2000000, chunk: 4 * 1048576});
  const LABEL = {draft: "Draft", released: "Released", obsolete: "Obsolete"};
  const STATUS = Object.freeze(Object.keys(LABEL));
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const fail = m => { throw Object.assign(Error(m), {quiet: true}); };
  function working(p) {
    const w = p?.revision;
    if (str(w) && w.trim()) return {letter: w.trim(), status: "draft", legacy: true};
    return plain(w) && str(w.letter) && w.letter.trim() ? w : null;
  }
  const isDraft = w => w?.status === "draft" && !w.legacy;
  const workingId = p => p?.revision?.id ?? null;
  // Open projects whose design a folder's design replaced, and which time: without an ID nothing else tells the two.
  const follows = new WeakMap();
  const follow = p => { follows.set(p, (follows.get(p) || 0) + 1); };
  // A project's open draft as an operation, a private draft or a folder keeps it. A draft is its ID, which a rename, a
  // save and a release keep. Waffle 0.8 wrote working records without one: those are told apart by label and status.
  const draftState = p => ({projectId: p?.id, workingId: workingId(p), workingStatus: p?.revision?.status ?? null,
    workingLetter: workingId(p) === null ? working(p)?.letter : undefined, follow: follows.get(p)});
  const sameState = (a, b) => ["projectId", "workingId", "workingStatus", "workingLetter"].every(key => a[key] === b[key]);
  // The states an open draft had before it had an ID, by its working record. Every writer that replaces the record of
  // the same draft passes the new one through carryDraft. A draft opened from its stored design has a new record, so it
  // is never taken for the design that was open without it.
  const earlier = new WeakMap();
  function carryDraft(p, record) {
    const states = [...earlier.get(p.revision) ?? []], was = draftState(p);
    if (was.workingId === null && !sameState(was, draftState({...p, revision: record}))) states.push(was);
    if (states.length) earlier.set(record, states);
    return record;
  }
  // What a project's own data does not say of its open draft: a workspace window's copy is given it (resume) as the main
  // window has it (lineage), so work held there follows the draft as it does in the main window.
  const lineage = p => ({follow: follows.get(p), earlier: earlier.get(p.revision)});
  function resume(p, {follow, earlier: states} = {}) {
    if (follow) follows.set(p, follow);
    if (states) earlier.set(p.revision, states);
  }
  // Whether the project still has the draft open that held, its draftState from before, names.
  const sameDraft = (held, p) => held.workingId !== null ? held.workingId === workingId(p) :
    [draftState(p), ...earlier.get(p?.revision) ?? []].some(state => sameState(held, state) && held.follow === state.follow);
  // Whether going back to a state held from before stays in the open draft. Work held then follows the draft to its
  // first ID; the design as it was then is not that draft's.
  const returnsToDraft = (held, p) => held.workingId === workingId(p) && sameDraft(held, p);
  const list = p => Array.isArray(p?.revisions) ? p.revisions.filter(r => plain(r) && str(r.id) && str(r.letter)) : [];
  const normalizeLetter = letter => String(letter ?? "").replace(/\s+/g, " ").trim().toUpperCase();
  // REV2 can itself be a label. Only try the friendly spelling of Rev 2 after literal lookup.
  function lookup(p, ref) {
    const all = list(p), id = plain(ref) ? ref.id : ref;
    // Open releases already have an entry. An open draft competes with every stored ID and label.
    const w = working(p);
    if (isDraft(w)) all.push(w);
    const entry = id && all.find(r => r.id === id);
    if (entry || (plain(ref) && id)) return entry || null;
    const key = String((plain(ref) ? ref.letter : ref) ?? "").trim();
    if (!key) return null;
    function byLetter(letter) {
      const exact = all.filter(r => r.letter === letter);
      const key = normalizeLetter(letter);
      const matches = exact.length ? exact : all.filter(r => normalizeLetter(r.letter) === key);
      if (matches.length > 1) fail("Revision " + letter + " is ambiguous. Use its revision ID.");
      return matches[0] || null;
    }
    const short = key.replace(/^rev(ision)?\s*/i, "");
    return byLetter(key) || (short && short !== key ? byLetter(short) : null);
  }
  // A saved selection can pin the snapshot as well as its ID or letter.
  function resolve(p, ref) {
    const entry = lookup(p, ref);
    if (entry && ref?.root != null && ref.root !== entry.root) fail("The selected revision no longer matches its snapshot.");
    return entry;
  }
  // History callers can only act on stored entries.
  function find(p, ref) {
    const entry = resolve(p, ref);
    return entry === p?.revision ? null : entry;
  }
  const isOpen = (p, ref) => isDraft(p?.revision) && resolve(p, ref) === p.revision;
  // A merge can keep several releases with one letter. Old records without
  // IDs can follow a status change only when the stored copy is unambiguous.
  function workingCopies(p, w = working(p)) {
    if (!w || w.legacy || w.status === "draft") return [];
    return list(p).filter(r => r.status !== "draft" && (w.id ? r.id === w.id : r.letter === w.letter));
  }
  // A status from a newer Waffle is kept as written and treated as frozen (this build can't tell what it allows).
  const locked = p => { const w = working(p); return !!w && w.status != null && w.status !== "draft"; };
  // Undo records IDs before an edit because the edit may change entries in place.
  const frozen = rows => Array.isArray(rows) ? rows.filter(r => plain(r) && r.status !== "draft") : [];
  const releasedIds = rows => new Set(frozen(rows).map(r => r.id));
  const newReleases = (beforeIds, rows) => frozen(rows).filter(r => !beforeIds.has(r.id));
  // A revision operation may cross the lock only on its own project and synchronous stack.
  let permitted = null;
  function allow(fn, project) {
    const previous = permitted;
    permitted = project;
    try { return fn(); } finally { permitted = previous; }
  }
  const blocked = p => p !== permitted && locked(p);
  const statusLabel = s => Object.hasOwn(LABEL, s) ? LABEL[s] : typeof s === "string" && s ? s : "Draft";
  function message(p, next) {
    const w = working(p);
    const action = next ? "Project › Start a new revision… starts Rev " + next + "." : "Start a new revision to edit it.";
    return "Rev " + w.letter + " is " + statusLabel(w.status).toLowerCase() + " and read-only. " + action;
  }
  // The lock where an edit is committed: refused while the working revision is read-only, and when the edit released a
  // revision outside allow, whether it ends on that revision or on a draft after it (the history seals at either).
  // When fn has run and is refused, takeBack() removes what it added outside the undo journal (the frozen copy's chunks:
  // WaffleRevisionStore.markChunks), and the caller puts the rest of the project back. A host answers refused(error) as
  // it answers its own refusal.
  const refusals = new WeakSet();
  function refuse(p) {
    const error = Object.assign(Error(message(p)), {quiet: true});
    refusals.add(error);
    throw error;
  }
  const refused = error => refusals.has(error);
  function commit(p, fn, takeBack) {
    if (blocked(p)) refuse(p);
    const before = releasedIds(p.revisions), result = fn();
    if (p === permitted) return result;
    const [added] = newReleases(before, p.revisions);
    if (!locked(p) && !added) return result;
    const named = locked(p) ? p : {revision: added};
    takeBack?.();
    refuse(named);
  }
  // Where a draft came from, for its row and heading: "Rev A" while that revision exists; a record that names the
  // revision by id and finds none came from a draft since deleted. (Records written before 0.9 name only the label.)
  function fromLabel(p, r) {
    if (!r?.from) return null;
    if (!r.fromId) return "Rev " + r.from;
    const w = working(p);
    return list(p).some(x => x.id === r.fromId) || w && w.id === r.fromId ? "Rev " + r.from : "a deleted draft";
  }
  function fields(p) {
    const w = working(p);
    if (!w) return {};
    return {Revision: w.letter, RevisionStatus: statusLabel(w.status), RevisionDate: w.date || "", RevisionNotes: w.notes || "", RevisionFrom: w.from || ""};
  }
  // Only an open release shares an ID with an entry. Parking a draft always adds a separate entry.
  function checkDraftId(p, w = working(p)) {
    if (w?.status === "draft" && w.id && list(p).some(r => r.id === w.id))
      fail("Board revisions: the open draft needs a unique id.");
  }
  function validate(p) {
    const bad = m => fail("Board revisions: " + m), newer = !!(p?.atriumCompat?.newer || p?.atriumCompat?.readOnly);
    if (p?.revision != null && !str(p.revision)) {
      const w = p.revision;
      if (!plain(w) || !str(w.letter) || !w.letter.trim() || w.letter.length > LIMIT.letter + 32) bad("project.revision needs a letter.");
      if (w.status != null && !STATUS.includes(w.status) && !(newer && str(w.status) && w.status.length <= 40)) bad("the working revision status must be draft, released or obsolete.");
      if (w.notes != null && (!str(w.notes) || w.notes.length > LIMIT.notes)) bad("revision notes must be text of at most " + LIMIT.notes + " characters.");
      for (const k of ["date", "from", "issued"]) if (w[k] != null && (!str(w[k]) || w[k].length > 40)) bad("revision " + k + " must be short text.");
      for (const k of ["id", "fromId"]) if (w[k] != null && (!str(w[k]) || !w[k] || w[k].length > 300)) bad("revision " + k + " must be an id.");
    }
    if (p?.revisions != null) {
      if (!Array.isArray(p.revisions) || p.revisions.length > LIMIT.revisions) bad("project.revisions must be a list of at most " + LIMIT.revisions + ".");
      checkDraftId(p);
      const ids = new Set();
      for (const r of p.revisions) {
        if (!plain(r) || !str(r.id) || !r.id || r.id.length > 300 || ids.has(r.id)) bad("each revision needs a unique id.");
        ids.add(r.id);
        if (!str(r.letter) || !r.letter.trim() || r.letter.length > 40) bad("each revision needs a letter.");
        if (!STATUS.includes(r.status) && !(newer && str(r.status) && r.status.length <= 40)) bad("Rev " + r.letter + " has an unknown status.");
        if (!str(r.root) || !/^[0-9a-f]{32}$/.test(r.root)) bad("Rev " + r.letter + " has no snapshot.");
        if (r.notes != null && (!str(r.notes) || r.notes.length > LIMIT.notes)) bad("Rev " + r.letter + " notes are too long.");
        if (r.assets != null && (!Array.isArray(r.assets) || r.assets.some(a => !plain(a) || !str(a.sha256)))) bad("Rev " + r.letter + " names its assets wrongly.");
      }
    }
    // No store with revisions: not loaded yet (a folder project loads it on demand). A revision whose chunks the store
    // lacks (its pack missing or damaged) is unavailable, which reading it says; the project stays valid.
    if (p?.revisionStore != null) {
      if (!plain(p.revisionStore)) bad("project.revisionStore must be an object.");
      const keys = Object.keys(p.revisionStore);
      if (keys.length > LIMIT.chunks) bad("the revision store is too large.");
      for (const k of keys) if (!/^[0-9a-f]{32}$/.test(k) || !str(p.revisionStore[k]) || p.revisionStore[k].length > LIMIT.chunk) bad("the revision store has an invalid chunk.");
    }
    return p;
  }

  // The project fields that are not the design. windowData is one window's own: what it found unreadable in its folder,
  // and bytes waiting for its save. snapshotData adds the frozen copies, which folder projects load on demand; output
  // jobs need the working revision and descriptors regardless of which packs have been read. history adds the entries.
  // Whatever compares, shares or proposes a design takes these lists, so a field added here is left out everywhere.
  const windowData = Object.freeze(["revisionsUnavailable", "revisionAssets"]);
  const snapshotData = Object.freeze(["revisionStore", ...windowData]);
  const history = Object.freeze(["revisions", ...snapshotData]);
  function withoutSnapshotData(project) {
    const image = {...project};
    for (const field of snapshotData) delete image[field];
    return image;
  }

  return Object.freeze({LIMIT, STATUS, windowData, snapshotData, history, withoutSnapshotData, working, workingId, draftState, sameState, carryDraft, sameDraft, returnsToDraft, follow, lineage, resume, workingCopies, list, find, isDraft, isOpen, locked, releasedIds, newReleases, blocked, allow, commit, refused, message, statusLabel, normalizeLetter, fromLabel, fields, checkDraftId, validate});
})();
