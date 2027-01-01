"use strict";
// Marks, restores and reports commits on hosts without a journal (app/kernel/transactions/headless-keeper.js).
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
globalThis.WaffleHeadlessKeeper = (() => {
  const copyOf = globalThis.WaffleKernelHost.clone;
  const inPlace = (project, differ) => ({
    project: () => project,
    mark: () => { const kept = []; return {was: copyOf(project, kept), kept}; },
    putBack({kept}) {
      const own = new Map();
      for (let k = 0; k < kept.length; k += 2) own.set(kept[k + 1], kept[k]);
      for (const [copy, o] of own) { if (Array.isArray(o)) o.length = 0; else for (const k of Object.keys(o)) delete o[k]; for (const k of Object.keys(copy)) o[k] = own.get(copy[k]) ?? copy[k]; }
    },
    lockedChanges: ({was}) => globalThis.Waffle.locks.changes(globalThis.Waffle.locks.held(was), project),
    changedIds: ({was}) => {
      const c = globalThis.WaffleKernelHost?.collab?.();
      return globalThis.WaffleCommit.diffProjectIds(was, project, typeof c?.lockedIds === "function" ? c.lockedIds() : null);
    },
    documents: ({was}) => differ(was, project)
  });
  function notes(was, result) {
    const B = globalThis.WaffleBoardEdit, out = [...result.notes];
    for (const {doc, teardrops, followed} of result.followed.get("board") || []) {
      const settled = new Set([...teardrops, ...followed.map(i => i.id)]), before = settled.size && was.documents.find(d => d.id === doc.id);
      if (!before) continue;
      const plan = B.followPlan(before, was), n = new Set([...plan.stale, ...plan.changed.map(i => i.id)].filter(id => settled.has(id))).size;
      if (n) out.push(n + (n === 1 ? " teardrop or attached dimension of " : " teardrops and attached dimensions of ") + (doc.name || "the board") + (n === 1 ? " was out of place before this edit and is" : " were out of place before this edit and are") + " settled with it.");
    }
    return out;
  }
  return Object.freeze({copyOf, inPlace, notes});
})();
