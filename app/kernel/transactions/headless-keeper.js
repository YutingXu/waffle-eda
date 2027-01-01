"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// WaffleHeadlessKeeper: how WaffleCommit (commit.js) reads, marks and puts back a design on a host with no journal: the
// MCP server, and the scripts and extensions it runs. The editor has its undo store and does not load this file.
globalThis.WaffleHeadlessKeeper = (() => {
  const collab = () => globalThis.WaffleKernelHost?.get?.("collab") || null;

  /** Object-level soft-lock policy from the registered "collab" kernel service, if any. */
  function collabHeld(ids) {
    const policy = collab();
    if (!policy) return "";
    if (ids == null) {
      if (typeof policy.guardObjects === "function") return policy.guardObjects(null, {silent: true}) || "";
      if (typeof policy.held === "function") return policy.held(null, {silent: true}) || "";
      return "";
    }
    const list = Array.isArray(ids) ? ids : [...ids];
    if (!list.length) return "";
    if (typeof policy.guardObjects === "function") return policy.guardObjects(list, {silent: true}) || "";
    if (typeof policy.held === "function") return policy.held(list, {silent: true}) || "";
    return "";
  }

  /** Document edit-lock policy from the registered "collab" kernel service, if any. */
  function collabClosed(work) {
    const policy = collab();
    if (!policy) return "";
    if (typeof policy.closed === "function") {
      const why = policy.closed(work);
      if (why) return why;
    }
    const docId = typeof work?.doc === "string" ? work.doc : work?.doc?.id;
    const targets = work?.documents?.length ? work.documents : docId ? [docId] : [];
    for (const id of targets) {
      if (typeof policy.guardDocument === "function") {
        const why = policy.guardDocument(id, {silent: true});
        if (why) return why;
      } else if (typeof policy.isDocumentBlocked === "function" && policy.isDocumentBlocked(id)) {
        return "Document " + id + " is locked by another editing session.";
      }
    }
    return "";
  }

  /** Every item, document, or library id added, removed, or modified since `was` (only computed when collab is active). */
  function diffIds(was, now) {
    const changed = new Set();
    const diffList = (a = [], b = []) => {
      const before = new Map(a.map(o => [o?.id, o]));
      const after = new Map(b.map(o => [o?.id, o]));
      for (const [id, item] of before) {
        if (!id) continue;
        const next = after.get(id);
        if (!next || JSON.stringify(item) !== JSON.stringify(next)) changed.add(id);
      }
      for (const id of after.keys()) if (id && !before.has(id)) changed.add(id);
    };
    diffList(was?.library, now?.library);
    const oldDocs = new Map((was?.documents || []).map(d => [d?.id, d]));
    const newDocs = new Map((now?.documents || []).map(d => [d?.id, d]));
    for (const [id, doc] of oldDocs) {
      if (!id) continue;
      const next = newDocs.get(id);
      if (!next) { changed.add(id); for (const it of doc.items || []) if (it?.id) changed.add(it.id); continue; }
      diffList(doc.items, next.items);
    }
    for (const [id, doc] of newDocs) {
      if (!id || oldDocs.has(id)) continue;
      changed.add(id);
      for (const it of doc.items || []) if (it?.id) changed.add(it.id);
    }
    return [...changed];
  }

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
    lockedChanges: ({was}) => globalThis.Waffle.locks.changes(globalThis.Waffle.locks.held(was), project),
    closed: collabClosed,
    held: collabHeld,
    changedIds: ({was}) => collab() ? diffIds(was, project) : [],
    documents: ({was}) => differ(was, project)
  });

  /** What a commit has to say to the agent that made the edit: what its followers noted (result.notes), and one line for
   *  objects of a board that did not fit what they hang on before the edit either, as another program can leave them.
   *  was: the design before the edit. */
  function notes(was, result) {
    const B = globalThis.WaffleBoardEdit, out = [...result.notes];
    for (const {doc, teardrops, followed} of result.followed.get("board") || []) {
      const settled = new Set([...teardrops, ...followed.map(i => i.id)]), before = settled.size && was.documents.find(d => d.id === doc.id);
      if (!before) continue;
      const plan = B.followPlan(before, was), n = new Set([...plan.stale, ...plan.changed.map(i => i.id)].filter(id => settled.has(id))).size;
      if (n) out.push(n + (n === 1 ? " teardrop or attached dimension of " : " teardrops and attached dimensions of ") + (doc.name || "the board") +
        (n === 1 ? " was out of place before this edit and is" : " were out of place before this edit and are") + " settled with it.");
    }
    return out;
  }

  return Object.freeze({copyOf, inPlace, notes});
})();
