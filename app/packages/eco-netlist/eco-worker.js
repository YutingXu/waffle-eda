"use strict";
// Problems and the status bar compare the same committed board against the same sheets.
globalThis.WaffleECOWorker = (() => {
  const G = globalThis;
  const active = job => { for (const s of job.users) if (!s.aborted) return true; return false; };
  async function run(_operation, {boardId, summaryOnly}, {project, generation, signal, store, cache}) {
    const board = project.documents[store.documentIndex(boardId)];
    if (board?.kind !== "pcb") return {error:"The board is no longer loaded."};
    if (cache.eco?.generation !== generation) cache.eco = {generation, boards:new Map()};
    const {boards} = cache.eco;
    let job = boards.get(boardId);
    // A running plan every user abandoned may already have stopped: a later request starts its own.
    if (!job || !job.done && !active(job)) {
      const E = G.WaffleECO, started = job = {users:new Set([signal])};
      const forget = () => { if (boards.get(boardId) === started) boards.delete(boardId); };
      started.result = E.planAsync(project, {board:boardId, scope:"*", direction:"pcb", layout:false}, () => active(started)).then(plan => {
        if (!plan) { forget(); return null; }
        started.done = true;
        return {findings:G.WaffleECOFindings.forBoard(project, board, plan, store.itemPositions), status:E.comparisonSummary(plan)};
      }).catch(error => {
        forget();
        return {error:String(error.message || error)};
      });
      boards.set(boardId, started);
    }
    job.users.add(signal);
    try {
      const result = await job.result;
      if (!result || result.error) return result;
      return summaryOnly ? {status:result.status} : {findings:result.findings};
    } finally { job.users.delete(signal); }
  }
  return {run};
})();
