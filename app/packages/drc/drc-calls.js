"use strict";
// The design rule calls of WaffleAPI: api.drc() and api.rules.query() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("drc", "drc", {
  drc: {
    name: "design rule check", engine: "WaffleRules",
    // The rule modules that these rules need: a check without one says that it is missing.
    ready: (R, {project, doc}, o) => globalThis.WaffleDRC?.prepare(o.rules || R.stored(doc, project) || undefined),
    run: (R, {project, defs, doc}, o) => WaffleAPICalls.toPlain(R.checkBoard(doc, defs, o.rules || R.stored(doc, project) || undefined, {project, types: o.types, limit: o.limit}))
  },
  "rules.query": {
    name: "rule query", engine: "WaffleRules", lookup: true,
    run: (R, {project, doc}, {type, where}) => WaffleAPICalls.toPlain(R.query(doc, type, where, {project}))
  }
});
