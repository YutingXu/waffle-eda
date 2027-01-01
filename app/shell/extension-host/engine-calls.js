"use strict";
// The engine calls of extensions and console scripts (api-calls.js) in the background: one worker with a copy of the
// open design answers them one at a time, so the window stays free. It is kept for the next call for a while. What the
// page keeps up to date itself (call.steps) is answered here, some milliseconds between two turns of the page: the copy
// would have to be sent again after each edit.
//   run(method, input) -> {done, cancel(), subscribe(fn)} (WaffleJobHost.task). input.tool: whose call it is; extensions
//   take turns (turns.js). done has the call's answer. A cancel ends the call at once and its worker with it, and
//   leaving the project or draft ends them all
globalThis.WaffleEngineCalls = (() => {
  const IDLE = 30000, SILENCE = 300000; // ms: how long the worker waits for the next call, and an engine may say nothing
  const SLICE = 6;     // ms of the page at a time
  const CHANGED = "The design changed while preparing the request.";
  const calls = new Set(), take = WaffleExtensionTurns({most: 1}), takePage = WaffleExtensionTurns({most: 1});
  let copy = null, idle = 0, watch = null;
  function close() { clearTimeout(idle); watch?.(); copy?.close(); copy = watch = null; }
  // Not a timer: those of a window that is hidden wait for a second or longer.
  const turn = () => new Promise(resolve => {
    const {port1, port2} = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });
  const dragging = () => !!WaffleNavHost.drag()?.before;   // it moves objects without an edit
  async function onPage(call, {document: id, options}, signal) {
    const H = WaffleNavHost, edits = WaffleDesignSession.edits();
    const stands = () => { signal.throwIfAborted(); if (WaffleDesignSession.edits() !== edits) throw Error(CHANGED); };
    for (let round = 0; round < WaffleDesignSession.ROUNDS; round++) {
      while (dragging()) { await new Promise(resolve => setTimeout(resolve, 50)); stands(); }
      const project = H.project(), revision = H.revision();
      const steps = call.steps(globalThis[call.engine], {project, defs: H.defs(), doc: WaffleAPICalls.documentById(project, id), journal: WaffleJournal}, options);
      try {
        while (H.revision() === revision && !dragging()) {
          const till = performance.now() + SLICE;
          let step;
          do step = steps.next(); while (!step.done && step.value === undefined && performance.now() < till);   // a value: the next step is a long one
          if (step.done) { if (step.value !== undefined) return step.value; break; }
          await turn(); stands();
        }
      } finally { steps.return(); }
      await turn(); stands();
    }
    throw Error(CHANGED);
  }
  function run(method, input) {
    clearTimeout(idle);
    watch ||= WaffleProjectSession.whenLeft(WaffleNavHost, () => { for (const call of calls) call.cancel(); close(); });
    const asked = WaffleAPICalls.find(method), call = WaffleJobHost.task(async ({signal, use}) => {
      const end = await (asked.steps ? takePage : take)(input.tool, {signal});
      try {
        signal.throwIfAborted();
        if (asked.steps) return await onPage(asked, input, signal);
        copy ||= WaffleDesignSession.open(CHANGED, {worker: {...WaffleDesignCopy.worker, silenceMs: SILENCE}, follow: true,
          holding: {id: "engine-calls", owner: "extensions",
            of: () => WaffleNavHost.project(),
            bytes: () => 40e6 + 4e3 * (WaffleNavHost.project()?.documents?.reduce((n, d) => n + (d.items?.length || 0), 0) || 0)}});
        const project = WaffleNavHost.project();
        await copy.ready(signal, {shapes: !!asked.shapes?.(globalThis[asked.engine], {project, doc: input.document ? WaffleAPICalls.documentById(project, input.document) : null}, input.options)});
        signal.throwIfAborted();
        return await use(copy.run("api." + method, {...input, files: WaffleLazy.loadedFiles()}));
      } finally { end(); }
    });
    calls.add(call);
    const over = () => { calls.delete(call); if (!calls.size && watch) idle = setTimeout(close, IDLE); };
    call.done.then(over, over); // silent: the caller has the error
    return call;
  }
  return Object.freeze({run});
})();
