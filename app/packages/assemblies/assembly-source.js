"use strict";
// The boards of a product, for the editor: finds each child project, proves that it is the one the row names, and gives
// its saved bytes to the worker of assembly-jobs.js. Nothing of a child is decoded or kept on the page, nothing is
// written to it, and no folder stays open after its read.
//
//   open(host) -> a reader for the open product, with a worker of its own until close():
//     load(product, {signal, progress({done, total, name})}) -> {load, read, missing}   every source, one at a time. load goes with each work
//     ask(work, input, {signal, progress}) -> the work's answer about what was read last; reads once more after a lost worker
//     current() -> Promise<boolean>        whether the product and every child on disk are still what was read
//     projects() -> [{id, name, path, used}]                recent projects and those of the product, for Add Board. Opens no dialog
//     offer({project} | {choose: true}, {revision}) -> {key, project: {id, name, path}} | null     one project read for a dialog; key for assembly.choices
//     locate(source) -> the new path | null                 after a click only: it may open the folder chooser
//     models(product, {use: "shape" | "release", options, signal, progress})               the STEP files that children only refer to, given to the worker
//     show(source, {document, object}) -> {status}          opens the child's working design and shows the object
//     close()
globalThis.WaffleAssemblySource = (() => {
  const G = globalThis, LATER = "Reading the boards of a product is not built yet.";
  /** One worker, kept until close(). Calls run in turn: a new run of a session would end the one before it. */
  function session() {
    const I = G.WaffleI18n, language = I?.locale?.() || "en";
    const held = G.WaffleJobHost.open({init: () => [{assembly: true, settings: G.WaffleTranslatorClient.userSettings(), language, messages: I?.catalogue?.(language) || null}]});
    let last = Promise.resolve(), closed = false;
    async function run(work, input, {signal, progress} = {}) {
      if (closed) throw Error("The assembly was closed.");
      signal?.throwIfAborted();
      const job = held.run(work, input);
      if (progress) job.subscribe(({detail}) => { if (detail) progress(detail); });
      signal?.addEventListener("abort", job.cancel, {once: true});
      try {
        const {value} = await job.done;
        if (value.refused) throw Object.assign(Error(value.refused.message), value.refused);
        return value.value;
      } finally { signal?.removeEventListener("abort", job.cancel); }
    }
    return Object.freeze({
      ask(work, input, options) {
        const made = last.then(() => run(work, input, options));
        last = made.catch(() => {}); // silent: probe. The caller has the error; the next call only waits for the end.
        return made;
      },
      close() { closed = true; held.close(); }
    });
  }
  function open(_host) {
    const jobs = session(), later = () => Promise.reject(Error(LATER));
    return Object.freeze({load: later, ask: later, current: later, projects: later, offer: later, locate: later, models: later, show: later, close: jobs.close});
  }
  return Object.freeze({open});
})();
