"use strict";
// The planners of the AI Assistant: api.autoplace(), api.routePlan() and api.planes() (app/kernel/runtime/api-calls.js).
// options.dryRun: the report alone.
(() => {
  const {register, toPlain} = globalThis.WaffleAPICalls;
  const call = (kind, name, label) => ({
    name, engine: "WaffleAutoplace", label, dry: true,
    ready: (P, {project, doc}, o) => P.ready(kind, o.dryRun ? null : doc, project),
    plan(P, {project, defs, doc, tell}, o) { const {moves, ...out} = P.feature(kind, project, doc.id, defs, o, tell); return {out: toPlain(out), shown: moves && toPlain(moves)}; },
    show(P, {doc, defs}, moves) { P.preview.show(doc, defs, moves); return () => P.preview.clear(); }
  });
  register("autoplace", "pcb", {
    autoplace: call("place", "placement plan", "Auto place (proposal)"),
    routePlan: call("route", "route plan", "Route plan (proposal)"),
    planes: call("planes", "plane plan", "Power planes (proposal)")
  });
})();
