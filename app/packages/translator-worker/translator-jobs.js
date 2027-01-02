"use strict";
// The translator's requests (import-worker-client.js) as jobs in the background (WaffleJobHost): each is a job of its
// own, so a cancel, a loss or a hang is its own too. Reading and writing share a worker, which does one at a time, as
// each can hold a whole design. The page has its client once this script has run.
(() => {
  const {use} = WaffleImport, J = globalThis.WaffleJobs, worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => {
      const src = globalThis.WaffleImportWorkerSource;
      if (!src) return undefined;
      const eng = globalThis.WaffleEngine?.workerSource?.() || "";
      return eng ? eng + "\n" + src : src;
    },
    most: 1, idleMs: 30000, silenceMs: 120000});
  J.work({id: "translate", owner: "translator"});
  for (const name of ["import", "export"]) J.kind({id: "translate." + name, owner: "translator", name, record: name, worker, run: function* (input) { return yield {work: "translate", input}; }});
  async function ask(kind, input, options) {
    // The desktop starts the worker from its text, a served page from its file. Only a translation loads the text.
    if (!/^https?:/i.test(globalThis.location?.href)) await WaffleLazy.need("WaffleImportWorkerSource");
    // Load the optional WebAssembly engine for bulk imports so embedded and served workers accelerate parsing.
    const wantsEngine = kind !== "export" && (typeof input === "function" || input?.operation === "translate-import" || input?.operation === "foreign-set");
    if (wantsEngine) {
      const loadEngine = globalThis.WaffleLazy?.engine?.();
      if (loadEngine) await loadEngine();
    }
    const variant = globalThis.WaffleEngine?.variant;
    const attach = data => !variant || !data || typeof data !== "object" ? data :
      "job" in data ? {...data, job: {...data.job, variant}} : {...data, variant};
    const withVariant = value => !variant ? value : typeof value === "function" ? async () => attach(await value()) : attach(value);
    // An export's open project is not copied in the middle of a drag, which moves its objects before it is an edit.
    return WaffleJobHost.ask("translate." + kind, kind === "export" ? (variant ? async () => attach(await WaffleNavHost.afterWorkspaceGesture(input)) : () => WaffleNavHost.afterWorkspaceGesture(input)) : withVariant(input), options);
  }
  use(ask);   // last: a script that this one needs may not have loaded, and then it stops before this
})();
