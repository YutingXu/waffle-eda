"use strict";
// api.length() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("length-tuning", "routing", {
  length: {
    name: "length report", engine: "WaffleLength",
    *steps(L, {project, defs, doc}, {doc: _, revision: _r, project: _p, routingIndex: _i, ...o}) {
      const r = WaffleAPICalls.toPlain(yield* L.lengthSteps(doc, defs, {...o, project}));
      // Per-segment detail is large; it is returned only on request.
      const rows = Array.isArray(r) ? r.map(e => (Array.isArray(e) ? {net: e[0], ...e[1]} : {...e, net: e.net ?? e.key})) : r;
      if (Array.isArray(rows) && !o.segments) for (const e of rows) if (Array.isArray(e.segments)) { e.segmentCount = e.segments.length; delete e.segments; }
      return Array.isArray(rows) && o.nets ? rows.filter(e => o.nets.includes(e.net)) : rows;
    }
  }
});
