"use strict";
// api.query.connectivity() for a board (app/kernel/runtime/api-calls.js). The page keeps a board's connections for the
// ratsnest: the answer is the pass that reads them, which costs what changed since the last one. Stored pours are read
// with the project's rules, as the ratsnest and the rule check read them.
globalThis.WaffleAPICalls.register("connectivity", "connectivity", {
  "query.connectivity": {
    name: "connectivity query", engine: "WaffleConnectivity",
    ready() { const L = globalThis.WaffleLazy; return L?.need && L.need("WaffleConnectivityLive"); },
    *steps(C, {project, defs, doc, journal}) {
      const read = {project}, live = journal && globalThis.WaffleConnectivityLive;
      const result = live ? yield* live.stages(doc, defs, journal, undefined, read) : C.inspect(doc, defs, undefined, read);
      return result && WaffleAPICalls.toPlain(result);
    }
  }
});
