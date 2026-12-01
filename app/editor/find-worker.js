"use strict";
// Search the shared worker's project snapshot. Only previews cross the bridge
// while typing; the worker keeps complete matches for a subsequent Replace.
globalThis.WaffleFindWorker = (() => {
  const F = globalThis.WaffleFindReplace;
  const check = signal => {
    if (signal?.aborted) throw Object.assign(Error("Search cancelled."), {name:"AbortError"});
  };
  const preview = hits => ({count:hits.length,hits:hits.slice(0,500)});
  async function run(operation, args, {project, generation, signal, store, cache}) {
    const {options, key, replacement, all, previous} = args;
    let entry = cache.find;
    if (entry?.project !== project || entry?.generation !== generation || entry?.key !== key) {
      check(signal);
      const steps = F.searchSteps(project,options);
      let result, until = performance.now() + 6;
      while (!(result = steps.next()).done) {
        if (performance.now() < until) continue;
        await new Promise(resolve => setTimeout(resolve,0));
        check(signal);
        until = performance.now() + 6;
      }
      entry = cache.find = {project,generation,key,hits:result.value};
    }
    check(signal);
    const {hits} = entry;
    if (operation === "find-search") return preview(hits);
    const index = all || !previous ? 0 : Math.max(0,hits.findIndex(hit =>
      hit.docId === previous.docId && hit.id === previous.id && hit.key === previous.key));
    const targets = all ? hits : hits.slice(index,index+1);
    const changes = F.replacementPlan(targets,replacement,options);
    for (const change of changes) {
      const docIndex = store.documentIndex(change.docId);
      const itemIndex = store.itemPositions(project.documents[docIndex])?.get(change.id);
      if (itemIndex === undefined) throw Error("The design changed. Find the text again.");
      Object.assign(change,{docIndex,itemIndex});
    }
    return {index,hit:all ? undefined : targets[0],changes};
  }
  return Object.freeze({run});
})();
