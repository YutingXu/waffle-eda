"use strict";
// The translator's requests (import-worker-client.js) as jobs in the background (WaffleJobHost): each is a job of its
// own, so a cancel, a loss or a hang is its own too. Reading and writing share a worker, which does one at a time, as
// each can hold a whole design.
(() => {
  const J = globalThis.WaffleJobs, worker = Object.freeze({file: "packages/translator-worker/import-worker.js", source: () => globalThis.WaffleImportWorkerSource,
    most: 1, idleMs: 30000, silenceMs: 120000});
  J.work({id: "translate", owner: "translator"});
  for (const name of ["import", "export"]) J.kind({id: "translate." + name, owner: "translator", name, record: name, worker, run: function* (input) { return yield {work: "translate", input}; }});
  WaffleTranslatorClient.use(async (kind, input, options) => {
    // The desktop starts the worker from its text, a served page from its file. Only a translation loads the text.
    if (!/^https?:/i.test(globalThis.location?.href)) await WaffleLazy.need("WaffleImportWorkerSource");
    return WaffleJobHost.ask("translate." + kind, input, options);
  });
})();
