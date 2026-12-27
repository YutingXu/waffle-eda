"use strict";
// The engine calls of extensions and console scripts (api-calls.js) in the background: one worker with a copy of the
// open design answers them in turn, so the window stays free. It is kept for the next call for a while.
//   run(method, input) -> {done, cancel(), subscribe(fn)} (WaffleJobHost.task). done has the call's answer. A cancel ends
//   the call at once and its worker with it, and leaving the project or draft ends them all
globalThis.WaffleEngineCalls = (() => {
  const IDLE = 30000, SILENCE = 300000; // ms: how long the worker waits for the next call, and an engine may say nothing
  const calls = new Set();
  let copy = null, last = null, idle = 0, watch = null;
  function close() { clearTimeout(idle); watch?.(); copy?.close(); copy = watch = null; }
  function run(method, input) {
    clearTimeout(idle);
    watch ||= WaffleProjectSession.whenLeft(WaffleNavHost, () => { for (const call of calls) call.cancel(); close(); });
    const before = last, call = WaffleJobHost.task(async ({signal, use}) => {
      await before;
      signal.throwIfAborted();
      copy ||= WaffleDesignSession.open("The design changed while preparing the request.", {...WaffleDesignCopy.worker, silenceMs: SILENCE});
      await copy.ready(signal);
      signal.throwIfAborted();
      return use(copy.run("api." + method, {...input, files: WaffleLazy.loadedFiles()}));
    });
    calls.add(call);
    const over = () => { calls.delete(call); if (!calls.size && watch) idle = setTimeout(close, IDLE); };
    last = call.done.then(over, over); // silent: the caller has the error
    return call;
  }
  return Object.freeze({run});
})();
