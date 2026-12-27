"use strict";
// api.query.connectivity() for a board (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("connectivity", "connectivity", {
  "query.connectivity": {name: "connectivity query", engine: "WaffleConnectivity", run: (C, {defs, doc}) => WaffleAPICalls.toPlain(C.inspect(doc, defs))}
});
