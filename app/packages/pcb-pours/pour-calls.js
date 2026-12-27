"use strict";
// api.pour() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("polygon-pour", "pours", {
  pour: {
    name: "copper pour", engine: "WafflePolygonPour", label: "Repour polygons",
    // The modules the board's copper rules need are loaded first.
    ready: (P, {project, doc}) => P.queryPending(doc, {project}) ? P.queryReady(doc, {project}) : undefined,
    plan: (P, {project, defs, doc, tell}, o) => ({out: {report: WaffleAPICalls.toPlain(P.apply(doc, defs, {...o, project, onProgress: tell}))}})
  }
});
