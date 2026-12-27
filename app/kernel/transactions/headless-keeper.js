"use strict";
// WaffleHeadlessKeeper: how WaffleCommit (commit.js) reads, marks and puts back a design on a host with no journal: the
// MCP server, its commands and scripts. The editor has its undo store and does not load this file.
globalThis.WaffleHeadlessKeeper = (() => {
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
    documents: ({was}) => differ(was, project)
  });

  return Object.freeze({copyOf, inPlace});
})();
