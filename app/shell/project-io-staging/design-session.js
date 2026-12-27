"use strict";
// One worker with a copy of the open design (design-copy.js), for the runs that ask it something, one at a time.
//   open(refusal, worker) -> {ready(signal, again), run(kind, input), close()}
//   ready    a worker whose copy is the design as it is now: the one there is, or a new one, and then true. again(more)
//            true asks for a new one too; more: the page has loaded scripts since. refusal: what a run says when the
//            design changes while it is sent
globalThis.WaffleDesignSession = (() => {
  // All that the copy holds of the open design: its edits, what changes without one (WaffleRules.unrecorded: a loaded
  // enclosure or 3D model, adopted copper, the day, the language) and the user's settings.
  function state() {
    const H = WaffleNavHost, project = H.project();
    return JSON.stringify([H.projectEpoch?.(), H.authoredRevision?.(), H.revision?.(), project.activeVariant, WaffleTranslatorClient.userSettings(),
      project.documents.filter(d => d.kind === "pcb").map(WaffleRules.unrecorded)]);
  }
  function open(refusal, worker) {
    let session = null, told = null, scripts = 0;
    // The page edits on between two parts; half of one design and half of another is no design.
    function* parts(files) {
      const all = WaffleDesignCopy.design(WaffleNavHost.project(), {files, settings: WaffleTranslatorClient.userSettings()});
      for (let took;;) {
        const {done, value} = all.next(took);
        if (done) return;
        if (state() !== told) throw Error(refusal);
        took = yield value;
      }
    }
    return Object.freeze({
      async ready(signal, again) {
        await WaffleLazy.need("WaffleImportWorkerSource");
        signal.throwIfAborted();   // no worker for a run that is over
        const files = WaffleLazy.loadedFiles(), now = state();
        if (session && told === now && !again?.(scripts !== files.length)) return false;
        session?.close();
        session = WaffleJobHost.open({init: () => parts(files), worker}); told = now; scripts = files.length;
        return true;
      },
      run(kind, input) { if (!session) throw Error("The design's worker is closed."); return session.run(kind, input); },
      close() { session?.close(); session = null; }
    });
  }
  return Object.freeze({open});
})();
