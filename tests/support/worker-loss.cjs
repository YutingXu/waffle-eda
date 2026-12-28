"use strict";
// Workers that can be lost, for the *-worker-loss.cjs suites: the app's own workers on real threads (worker-threads.cjs),
// where the next message a suite names ends the worker, as one that ran out of memory does, or is never answered.
//   install({limits: {ms: ms}, prepare, only}) -> {lose(asks, how, answers), left(), block(n), started, alive(), restore()}
//     lose     how: "asked" (it dies with the request unread), "answered" (it did the work, and dies before the answer
//              arrives) or "silent" (nothing comes back any more). asks(message) names the request, answers(data, message)
//              its answer. Faults are met in the order given, one each
//     left     the faults not met yet
//     block    the next n workers do not start
//     only     tells the workers meant from their source text: block, started and alive leave the others out
//     limits   the app's waiting times to run shorter
const threads = require("./worker-threads.cjs");

const PROBE = "postMessage(0)";   // (WaffleWorkerPool.runs: workers run here, one of them was only lost)
function install({limits = {}, prepare, only: meant = () => true} = {}) {
  const only = text => text !== PROBE && meant(text);
  const faults = [], {setTimeout} = globalThis;
  let blocked = 0;
  const threaded = threads.install({prepare, refuse: text => only(text) && blocked > 0 && !!blocked--}), Plain = globalThis.Worker;
  globalThis.setTimeout = (fn, ms, ...rest) => setTimeout(fn, limits[ms] ?? ms, ...rest);
  globalThis.Worker = class extends Plain {
    postMessage(message, transfer) {
      if (this.lost) return;
      const fault = faults[0];
      if (!fault?.asks(message)) { super.postMessage(message, transfer); return; }
      faults.shift();
      if (fault.how === "silent") { this.lost = true; return; }
      if (fault.how === "asked") { this.die(); return; }
      const {onmessage} = this;
      this.onmessage = event => { if (this.lost) return; if (fault.answers(event.data, message)) this.die(); else onmessage.call(this, event); };
      super.postMessage(message, transfer);
    }
    die() {
      if (!this.alive || this.lost) return;
      this.lost = true;
      this.thread.removeAllListeners("exit");
      this.thread.terminate();
      setTimeout(() => { if (this.alive) { this.alive = false; this.onerror?.({message: "Out of memory", preventDefault() {}}); } }, 0);
    }
  };
  const started = () => threaded.started.filter(worker => only(worker.source));
  return {get started() { return started(); }, alive: () => started().filter(worker => worker.alive).length, left: () => faults.length, block: n => { blocked = n; },
    lose(asks, how = "asked", answers = () => true) { faults.push({asks, how, answers}); },
    restore() { globalThis.setTimeout = setTimeout; threaded.restore(); }};
}
module.exports = {install};
