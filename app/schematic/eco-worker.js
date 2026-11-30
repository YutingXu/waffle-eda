"use strict";
// Problems and the status bar compare the same committed board against the same sheets.
globalThis.AtriumECOWorker = (() => {
  const G = globalThis;
  async function run(_operation, {boardId, summaryOnly}, {project, generation, signal, store, cache}) {
    const board = project.documents[store.documentIndex(boardId)];
    if (board?.kind !== "pcb") return {error:"The board is no longer loaded."};
    if (cache.eco?.generation !== generation) cache.eco = {generation, boards:new Map()};
    const {boards} = cache.eco;
    let job = boards.get(boardId);
    if (!job) {
      const users = new Set([signal]), E = G.AtriumECO;
      const active = () => { for (const s of users) if (!s.aborted) return true; return false; };
      const result = E.planAsync(project, {board:boardId, scope:"*", direction:"pcb", layout:false}, active).then(plan => {
        if (!plan) { boards.delete(boardId); return null; }
        return {findings:G.AtriumECOFindings.forBoard(project, board, plan, store.itemPositions), status:E.comparisonSummary(plan)};
      }).catch(error => {
        boards.delete(boardId);
        return {error:String(error.message || error)};
      });
      job = {result, users};
      boards.set(boardId, job);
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
