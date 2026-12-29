"use strict";
// What the extension host (extensions.js) has in an editor window and not in MCP: a worker for the engine calls of the
// API, and the progress of a declared job.
globalThis.WaffleExtensions.provide({
  engine: async (method, input) => (await WaffleLazy.need("WaffleEngineCalls")).run(method, input),
  // In the status bar with Cancel, as any command without a surface of its own: it takes no keyboard from what the user does.
  show(job, spec, name) {
    WaffleLazy.need("WaffleUIKit").then(K => K.statusJob(job, p => (name + ": " + p.label).slice(0, 60)), error => WaffleNavHost.info(error.message));
  }
});
WaffleKernelHost.when("apiCalls", C => C.registerPrepare("transaction", "sch-place",
  ({project, ids}) => !globalThis.WaffleSchPlace &&
    project.documents.some(d => d.kind === "schematic" && d.items.some(i => ids.has(i.id)))
    ? () => WaffleLazy.need("WaffleSchPlace") : null), "prepare:sch-place");
