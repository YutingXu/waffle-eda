"use strict";
// The design rule calls of WaffleAPI: api.drc() and api.rules.query() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("drc", "drc", {
  drc: {
    name: "design rule check", engine: "WaffleRules",
    // The rule modules that these rules need (WaffleDRC.prepare): a check without one skips its rules. A board that was
    // never shown has none of them, nor WaffleDRC.
    ready(R, {project, doc}, o) {
      const prepare = () => globalThis.WaffleDRC?.prepare(o.rules || R.stored(doc, project) || undefined, doc), L = globalThis.WaffleLazy;
      return globalThis.WaffleDRC || !L?.need ? prepare() : L.need("WaffleDRC").then(prepare);
    },
    shapes: (R, {project, doc}, o) => R.measuresBodies(o.rules || R.stored(doc, project), doc),
    run(R, {project, defs, doc, tell}, o) {
      const rules = o.rules || R.stored(doc, project) || undefined, r = R.checkBoard(doc, defs, rules, {project, types: o.types, limit: o.limit, tell});
      if (!R.fullyChecked(r)) r.complete = false;   // (its notes name what was not checked)
      return WaffleAPICalls.toPlain(r);
    }
  },
  "rules.query": {
    name: "rule query", engine: "WaffleRules", lookup: true,
    run: (R, {project, doc}, {type, where}) => WaffleAPICalls.toPlain(R.query(doc, type, where, {project}))
  }
});
