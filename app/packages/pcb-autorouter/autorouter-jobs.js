"use strict";
// The autorouter's runs in the background (WaffleJobHost), for its dialog. MCP, scripts and tests route with routeBoard.
//   run(job, {onProgress, onRestart}) -> {promise, cancel}   promise resolves to the core's result. A cancel ends the run at
//   once, without one. onRestart(): the worker was lost, and the job starts again from its beginning in a new one
globalThis.WaffleAutorouterJobs = (() => {
  const J = globalThis.WaffleJobs;
  J.work({id: "route", owner: "autorouter"});
  // As many as are asked for, and for as long as they take. A job has its own time limit (options.timeLimit), which holds
  // for each attempt: after a loss the second one has all of it.
  J.kind({id: "route", owner: "autorouter", name: "autorouter", record: "routing", run: function* (input) { return yield {work: "route", input}; },
    worker: Object.freeze({source: WaffleAutorouter.workerSource, file: "packages/pcb-autorouter/autorouter-worker.js"})});
  function run(job, {onProgress, onRestart} = {}) {
    let asked = 0;
    const route = WaffleJobHost.run("route", () => { if (asked++) onRestart?.(); return {job}; });
    if (onProgress) route.subscribe(({detail}) => { if (detail) onProgress(detail); });
    return {promise: route.done.then(({value}) => value), cancel: route.cancel};
  }
  WaffleAutorouter.use(run);
  return Object.freeze({run});
})();
