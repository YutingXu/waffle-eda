"use strict";
// The translator's requests (import-worker-client.js) as jobs in the background (WaffleJobHost): each is a job of its
// own, so a cancel, a loss or a hang is its own too. Reading and writing share a worker, which does one at a time, as
// each can hold a whole design. The page has its client once this script has run.
(() => {
  const {use} = WaffleImport, J = globalThis.WaffleJobs;
  const ENGINE_OPS = new Set(["translate-import", "foreign-set", "source-copy"]);
  const worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => globalThis.WaffleImportWorkerSource, engine: true,
    most: 1, idleMs: 30000, silenceMs: 120000});
  J.work({id: "translate", owner: "translator"});
  for (const name of ["import", "export"]) J.kind({id: "translate." + name, owner: "translator", name, record: name, worker, run: function* (input) { return yield {work: "translate", input}; }});
  async function ask(kind, input, options) {
    // The desktop starts the worker from its text, a served page from its file. Only a translation loads the text.
    if (!/^https?:/i.test(globalThis.location?.href)) await WaffleLazy.need("WaffleImportWorkerSource");
    // Load the optional WebAssembly engine for bulk imports so embedded and served workers accelerate parsing.
    const op = options?.operation ?? (input && typeof input === "object" ? input.operation : undefined);
    if (ENGINE_OPS.has(op)) {
      const loadEngine = globalThis.WaffleLazy?.engine?.();
      if (loadEngine) await loadEngine();
    }
    const variant = globalThis.WaffleEngine?.variant;
    const attach = data => !variant || !data || typeof data !== "object" ? data :
      "job" in data ? {...data, job: {...data.job, variant}} : {...data, variant};
    // An export's open project is not copied in the middle of a drag, which moves its objects before it is an edit.
    const job = kind === "export" ? () => WaffleNavHost.afterWorkspaceGesture(input) : input;
    const payload = !variant ? job : typeof job === "function" ? async () => attach(await job()) : attach(job);
    return WaffleJobHost.ask("translate." + kind, payload, options);
  }
  use(ask);   // last: a script that this one needs may not have loaded, and then it stops before this
})();
