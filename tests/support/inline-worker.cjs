"use strict";
// The page's background jobs (WaffleJobHost) with their workers in this thread, for suites that also run under
// JavaScriptCore. A worker is the text that its kind makes, given its own self; messages arrive in turn, as copies would.
//   install() -> {started: [worker], restore()}   a worker has asked (each message it got) and stopped
const page = name => require(require("./app-source-paths.cjs").appFile(name + ".js"));
module.exports = function install() {
  const was = Object.getOwnPropertyDescriptor(globalThis, "WaffleWorkerPool"), started = [];
  globalThis.WaffleDiagnostics ||= {performance: null};
  globalThis.WaffleWorkerPool = {blobWorker(source) {
    const worker = {asked: [], stopped: false, terminate() { worker.stopped = true; }, postMessage(data) {
      worker.asked.push(data);
      Promise.resolve().then(() => { if (!worker.stopped) self.onmessage({data}); });
    }};
    const self = {postMessage(data) { Promise.resolve().then(() => { if (!worker.stopped) worker.onmessage({data}); }); }};
    new Function("self", source)(self);
    started.push(worker);
    return worker;
  }};
  for (const name of ["layers", "jobs", "job-host"]) page(name);
  return {started, restore() { if (was) Object.defineProperty(globalThis, "WaffleWorkerPool", was); else delete globalThis.WaffleWorkerPool; }};
};
