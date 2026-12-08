"use strict";
// tests/workers/live-pour-worker.cjs again, with the refill worker given nested workers: it then hands
// its solves to solve workers, every stale pour at once, as it does in a browser (live-pour-worker.js
// solverPool, polygon-pour.js repourParallel and stickySolveSource). Without them a Node run solves
// each pour in the refill worker, and that path was the only one these checks covered. Every check
// of that test must hold: the copper and the signatures equal a full repour's after each edit.
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
process.env.POUR_SOLVERS = "1";
require("./live-pour-worker.cjs");
globalThis.__testDone.catch(e => {console.error(e);process.exitCode = 1;});
